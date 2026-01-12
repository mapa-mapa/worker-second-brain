const NOTION_VERSION = "2022-06-28";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/slack/events") {
      return handleSlackEvent(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(event, env));
  },
};

async function handleSlackEvent(request, env, ctx) {
  const rawBody = await request.text();

  const verified = await verifySlackSignature(
    request,
    env.SLACK_SIGNING_SECRET,
    rawBody
  );
  if (!verified) {
    return new Response("invalid signature", { status: 401 });
  }

  const payload = JSON.parse(rawBody);

  if (payload.type === "url_verification") {
    return Response.json({ challenge: payload.challenge });
  }

  if (request.headers.get("x-slack-retry-num")) {
    return new Response("ok");
  }

  if (payload.type !== "event_callback") {
    return new Response("ok");
  }

  const event = payload.event || {};
  if (event.type !== "message") return new Response("ok");
  if (event.bot_id) return new Response("ok");
  if (event.subtype && event.subtype !== "thread_broadcast") {
    return new Response("ok");
  }
  if (env.SLACK_CHANNEL_ID && event.channel !== env.SLACK_CHANNEL_ID) {
    return new Response("ok");
  }

  const text = (event.text || "").trim();
  if (!text) return new Response("ok");

  // Check for digest trigger commands (not in a thread)
  if (!event.thread_ts) {
    const lowerText = text.toLowerCase();
    if (lowerText === "daily" || lowerText === "/daily") {
      ctx.waitUntil(runDailyDigest(env));
      return new Response("ok");
    }
    if (lowerText === "weekly" || lowerText === "/weekly") {
      ctx.waitUntil(runWeeklyReview(env));
      return new Response("ok");
    }
    if (lowerText === "tomorrow" || lowerText === "/tomorrow") {
      ctx.waitUntil(runTomorrowView(env));
      return new Response("ok");
    }
  }

  const isFix = event.thread_ts && isFixCommand(text);
  if (event.thread_ts && !isFix) {
    return new Response("ok");
  }

  const threadTs = event.thread_ts || event.ts;

  if (isFix) {
    ctx.waitUntil(handleFix(env, threadTs, text));
  } else {
    ctx.waitUntil(handleCapture(env, text, threadTs));
  }

  return new Response("ok");
}

async function handleCapture(env, text, threadTs) {
  const nowIso = new Date().toISOString();
  const prefixed = extractPrefixedDestination(text);

  let classification;
  try {
    if (prefixed.destination) {
      const data = await forcedExtract(env, prefixed.cleanedText, prefixed.destination);
      classification = {
        destination: prefixed.destination,
        confidence: 1,
        data,
      };
    } else {
      classification = await classify(env, text);
    }
  } catch (err) {
    console.error("classification error", err);
    await createInboxLog(env, {
      originalText: text,
      filedTo: "Needs Review",
      destinationName: "Parse Error",
      confidence: 0,
      status: "Needs Review",
      threadTs,
      nowIso,
    });
    await sendSlackReply(env, threadTs, needsReviewMessage(0));
    return;
  }

  const destination = normalizeDestination(classification.destination);
  const confidence = Number(classification.confidence) || 0;
  const data = classification.data || {};

  if (destination === "needs_review" || confidence < 0.6) {
    await createInboxLog(env, {
      originalText: text,
      filedTo: "Needs Review",
      destinationName: "Pending Classification",
      confidence,
      status: "Needs Review",
      threadTs,
      nowIso,
    });
    await sendSlackReply(env, threadTs, needsReviewMessage(confidence));
    return;
  }

  const created = await createDestinationRecord(env, destination, data, nowIso);
  await createInboxLog(env, {
    originalText: text,
    filedTo: destinationLabel(destination),
    destinationName: created.name,
    destinationUrl: created.url,
    confidence,
    status: "Filed",
    threadTs,
    recordId: created.id,
    nowIso,
  });

  await sendSlackReply(env, threadTs, filedMessage(destination, created.name, confidence, data.due_date));
}

async function handleFix(env, threadTs, text) {
  const parsed = parseFixCommand(text, env);
  if (!parsed.valid) {
    await sendSlackReply(env, threadTs, invalidFixMessage());
    return;
  }

  const logItem = await findInboxLogByThreadTs(env, threadTs);
  if (!logItem) {
    await sendSlackReply(env, threadTs, "I could not find an Inbox Log entry for this thread.");
    return;
  }

  const recordId = getRichText(logItem.properties?.["Notion Record ID"]);

  // Handle field updates (rename, due, status, done)
  if (parsed.action === "rename" || parsed.action === "due" || parsed.action === "status" || parsed.action === "done") {
    if (!recordId) {
      await sendSlackReply(env, threadTs, "I could not find the Notion record to update.");
      return;
    }

    const updateProps = {};
    let confirmMessage = "";

    if (parsed.action === "rename") {
      updateProps.Name = titleProp(parsed.value);
      confirmMessage = `✅ Renamed to: ${parsed.value}`;
      // Also update the Inbox Log destination name
      await updateNotionPage(env, logItem.id, { "Destination Name": richTextProp(parsed.value) });
    } else if (parsed.action === "due") {
      updateProps["Due Date"] = parsed.value ? dateProp(parsed.value) : { date: null };
      confirmMessage = parsed.value ? `✅ Due date set to: ${parsed.value}` : `✅ Due date removed`;
    } else if (parsed.action === "status") {
      updateProps.Status = selectProp(parsed.value);
      confirmMessage = `✅ Status changed to: ${parsed.value}`;
    } else if (parsed.action === "done") {
      updateProps.Status = selectProp("Done");
      confirmMessage = `✅ Marked as Done`;
    }

    try {
      await updateNotionPage(env, recordId, updateProps);
      await sendSlackReply(env, threadTs, confirmMessage);
    } catch (err) {
      console.error("update error", err);
      await sendSlackReply(env, threadTs, "I could not update that record. Make sure the field exists in the database.");
    }
    return;
  }

  // Handle category change (move to different database)
  if (parsed.action === "move") {
    const originalText = getTitleText(logItem.properties?.["Original Text"]);
    if (!originalText) {
      await sendSlackReply(env, threadTs, "I could not read the original text for this capture.");
      return;
    }

    let data;
    try {
      data = await forcedExtract(env, originalText, parsed.destination);
    } catch (err) {
      console.error("forced extract error", err);
      await sendSlackReply(env, threadTs, "I could not reclassify that message.");
      return;
    }

    const nowIso = new Date().toISOString();
    const created = await createDestinationRecord(env, parsed.destination, data, nowIso);

    const logUpdateProps = {
      "Filed To": selectProp(destinationLabel(parsed.destination)),
      "Destination Name": richTextProp(created.name),
      "Destination URL": { url: created.url },
      Confidence: { number: 1 },
      Status: selectProp("Fixed"),
      "Notion Record ID": richTextProp(created.id),
    };

    await updateNotionPage(env, logItem.id, logUpdateProps);

    if (env.ARCHIVE_ON_FIX === "true" && recordId && recordId !== created.id) {
      await archiveNotionPage(env, recordId);
    }

    await sendSlackReply(env, threadTs, `✅ Moved to ${destinationLabel(parsed.destination)}: ${created.name}`);
  }
}

async function handleScheduled(event, env) {
  const dailyCron = env.DAILY_CRON || "0 12 * * *";
  const weeklyCron = env.WEEKLY_CRON || "0 22 * * 0";

  if (event.cron === dailyCron) {
    await runDailyDigest(env);
  }

  if (event.cron === weeklyCron) {
    await runWeeklyReview(env);
  }
}

async function runDailyDigest(env) {
  const today = formatDate(new Date());

  const projects = await queryNotionDatabase(env, env.NOTION_DB_PROJECTS, {
    property: "Status",
    select: { equals: "Active" },
  }, 20);

  const people = await queryNotionDatabase(env, env.NOTION_DB_PEOPLE, {
    property: "Follow-ups",
    rich_text: { is_not_empty: true },
  }, 10);

  const admin = await queryNotionDatabase(env, env.NOTION_DB_ADMIN, {
    and: [
      { property: "Status", select: { equals: "Todo" } },
      { property: "Due Date", date: { on_or_before: today } },
    ],
  }, 10);

  const context = buildDailyContext(projects, people, admin);
  const prompt = DAILY_DIGEST_PROMPT(context, today);
  const digest = await callLLM(env, prompt, { maxTokens: 600, temperature: 0.4 });

  await sendDigest(env, digest);
}

async function runTomorrowView(env) {
  const timeZone = env.USER_TIMEZONE || "Europe/Istanbul";
  const now = new Date();

  // Get tomorrow's date in user's timezone
  const tomorrowLocal = new Date(now.toLocaleString("en-US", { timeZone }));
  tomorrowLocal.setDate(tomorrowLocal.getDate() + 1);
  const tomorrow = formatDateInTimeZone(tomorrowLocal, timeZone);

  // Get admin tasks due tomorrow (only Todo status)
  const adminTasks = await queryNotionDatabase(env, env.NOTION_DB_ADMIN, {
    and: [
      { property: "Status", select: { equals: "Todo" } },
      { property: "Due Date", date: { equals: tomorrow } },
    ],
  }, 20);

  // Get projects due tomorrow (exclude Done)
  const projects = await queryNotionDatabase(env, env.NOTION_DB_PROJECTS, {
    and: [
      { property: "Due Date", date: { equals: tomorrow } },
      { property: "Status", select: { does_not_equal: "Done" } },
    ],
  }, 20);

  // Get ideas due tomorrow
  const ideas = await queryNotionDatabase(env, env.NOTION_DB_IDEAS, {
    property: "Due Date",
    date: { equals: tomorrow },
  }, 20);

  // Get people due tomorrow (follow-ups scheduled)
  const people = await queryNotionDatabase(env, env.NOTION_DB_PEOPLE, {
    property: "Due Date",
    date: { equals: tomorrow },
  }, 20);

  const context = buildTomorrowContext(adminTasks, projects, ideas, people, tomorrow);
  const prompt = TOMORROW_VIEW_PROMPT(context, tomorrow);
  const view = await callLLM(env, prompt, { maxTokens: 500, temperature: 0.3 });

  await sendDigest(env, view);
}

async function runWeeklyReview(env) {
  const today = new Date();
  const weekAgo = new Date(today);
  weekAgo.setUTCDate(today.getUTCDate() - 7);

  const inboxLog = await queryNotionDatabase(env, env.NOTION_DB_INBOX_LOG, {
    property: "Created",
    date: { on_or_after: formatDate(weekAgo) },
  }, 50);

  const projects = await queryNotionDatabase(env, env.NOTION_DB_PROJECTS, {
    or: [
      { property: "Status", select: { equals: "Active" } },
      { property: "Status", select: { equals: "Waiting" } },
      { property: "Status", select: { equals: "Blocked" } },
    ],
  }, 30);

  const formatted = buildWeeklyContext(inboxLog, projects);
  const prompt = WEEKLY_REVIEW_PROMPT(formatted.context, formatted.totalCaptures);
  const review = await callLLM(env, prompt, { maxTokens: 900, temperature: 0.4 });

  await sendDigest(env, review);
}

function extractPrefixedDestination(text) {
  const match = text.match(/^(person|people|project|projects|idea|ideas|admin|task|errand)\s*:\s*(.*)$/i);
  if (!match) return { destination: null, cleanedText: text };

  const prefix = match[1].toLowerCase();
  const cleanedText = match[2].trim();
  const destination = normalizeDestination(prefix);

  return { destination, cleanedText };
}

function isFixCommand(text) {
  return /\bfix\s*:/i.test(text);
}

function parseFixCommand(text, env) {
  const match = text.match(/fix\s*:\s*(.+)/i);
  if (!match) return { valid: false };

  const correction = match[1].trim();
  const correctionLower = correction.toLowerCase();

  // Check for "done" command
  if (correctionLower === "done" || correctionLower === "mark done" || correctionLower === "complete") {
    return { valid: true, action: "done" };
  }

  // Check for "rename to [new name]"
  const renameMatch = correction.match(/^rename\s+(?:to\s+)?(.+)$/i);
  if (renameMatch) {
    return { valid: true, action: "rename", value: renameMatch[1].trim() };
  }

  // Check for "due [date]" or "due: [date]"
  const dueMatch = correction.match(/^due\s*:?\s*(.*)$/i);
  if (dueMatch) {
    const dateStr = dueMatch[1].trim();
    if (!dateStr || dateStr.toLowerCase() === "none" || dateStr.toLowerCase() === "remove") {
      return { valid: true, action: "due", value: null };
    }
    const parsedDate = parseDateFromText(dateStr, env);
    if (parsedDate) {
      return { valid: true, action: "due", value: parsedDate };
    }
    return { valid: false };
  }

  // Check for "status [active/waiting/blocked/done/someday/todo]"
  const statusMatch = correction.match(/^status\s*:?\s*(.+)$/i);
  if (statusMatch) {
    const statusValue = statusMatch[1].trim().toLowerCase();
    const statusMap = {
      active: "Active",
      waiting: "Waiting",
      blocked: "Blocked",
      done: "Done",
      someday: "Someday",
      todo: "Todo",
    };
    if (statusMap[statusValue]) {
      return { valid: true, action: "status", value: statusMap[statusValue] };
    }
    return { valid: false };
  }

  // Check for category/destination change (move to different database)
  const destinations = {
    people: ["people", "person"],
    projects: ["projects", "project"],
    ideas: ["ideas", "idea"],
    admin: ["admin", "task", "errand"],
  };

  for (const [dest, keywords] of Object.entries(destinations)) {
    for (const keyword of keywords) {
      if (correctionLower.includes(keyword)) {
        return { valid: true, action: "move", destination: dest };
      }
    }
  }

  return { valid: false };
}

function parseDateFromText(text, env) {
  const timeZone = env?.USER_TIMEZONE || "Europe/Istanbul";
  const now = new Date();
  const today = new Date(now.toLocaleString("en-US", { timeZone }));
  const textLower = text.toLowerCase().trim();

  // Handle relative dates
  if (textLower === "today") {
    return formatDateInTimeZone(today, timeZone);
  }
  if (textLower === "tomorrow") {
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return formatDateInTimeZone(tomorrow, timeZone);
  }
  if (textLower === "next week") {
    const nextWeek = new Date(today);
    nextWeek.setDate(nextWeek.getDate() + 7);
    return formatDateInTimeZone(nextWeek, timeZone);
  }

  // Handle day names (monday, tuesday, etc.)
  const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const dayIndex = days.indexOf(textLower);
  if (dayIndex !== -1) {
    const currentDay = today.getDay();
    let daysToAdd = dayIndex - currentDay;
    if (daysToAdd <= 0) daysToAdd += 7; // Next occurrence
    const targetDate = new Date(today);
    targetDate.setDate(targetDate.getDate() + daysToAdd);
    return formatDateInTimeZone(targetDate, timeZone);
  }

  // Handle YYYY-MM-DD format
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return text;
  }

  // Handle MM/DD or DD/MM formats (assume MM/DD)
  const slashMatch = text.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
  if (slashMatch) {
    const month = parseInt(slashMatch[1], 10);
    const day = parseInt(slashMatch[2], 10);
    let year = slashMatch[3] ? parseInt(slashMatch[3], 10) : today.getFullYear();
    if (year < 100) year += 2000;
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  return null;
}

function normalizeDestination(value) {
  const input = (value || "").toLowerCase();
  if (["people", "person"].includes(input)) return "people";
  if (["projects", "project"].includes(input)) return "projects";
  if (["ideas", "idea"].includes(input)) return "ideas";
  if (["admin", "task", "errand"].includes(input)) return "admin";
  if (["needs_review", "needs review", "review"].includes(input)) return "needs_review";
  return "needs_review";
}

function destinationLabel(destination) {
  switch (destination) {
    case "people":
      return "People";
    case "projects":
      return "Projects";
    case "ideas":
      return "Ideas";
    case "admin":
      return "Admin";
    default:
      return "Needs Review";
  }
}

function filedMessage(destination, name, confidence, dueDate) {
  let message = `✅ Filed as ${destinationLabel(destination)}\n\n**${name}**`;
  if (dueDate) {
    message += `\nDue: ${dueDate}`;
  }
  message += `\nConfidence: ${confidence}\n\nReply "fix: [your correction]" if this is wrong.`;
  return message;
}

function needsReviewMessage(confidence) {
  return `🤔 I'm not sure how to classify this (confidence: ${confidence})\n\nCould you repost with a prefix?\n- "person: ..." for people\n- "project: ..." for projects\n- "idea: ..." for ideas\n- "admin: ..." for tasks/errands\n\nOr reply "fix: [category]" to classify this one.`;
}

function invalidFixMessage() {
  return `❓ I couldn't understand that fix command. Try:

**Move to category:**
• fix: people
• fix: projects
• fix: admin

**Change due date:**
• fix: due tomorrow
• fix: due monday
• fix: due 2025-01-15
• fix: due none

**Change status:**
• fix: status active
• fix: status waiting
• fix: status blocked
• fix: done

**Rename:**
• fix: rename to New Name`;
}

async function classify(env, text) {
  const timeContext = buildTimeContext(env);
  const prompt = CLASSIFICATION_PROMPT(text, timeContext);
  const responseText = await callLLM(env, prompt, { json: true, maxTokens: 700, temperature: 0.2 });
  return parseJsonFromText(responseText);
}

async function forcedExtract(env, text, destination) {
  const timeContext = buildTimeContext(env);
  const prompt = FORCED_CLASSIFICATION_PROMPT(text, destination, timeContext);
  const responseText = await callLLM(env, prompt, { json: true, maxTokens: 500, temperature: 0.2 });
  return parseJsonFromText(responseText);
}

async function callLLM(env, prompt, options = {}) {
  const provider = (env.LLM_PROVIDER || "anthropic").toLowerCase();
  const maxTokens = options.maxTokens || 700;
  const temperature = options.temperature ?? 0.2;

  if (provider === "openai") {
    if (!env.OPENAI_API_KEY) throw new Error("Missing OPENAI_API_KEY");

    const body = {
      model: env.OPENAI_MODEL || "gpt-4o-mini",
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
      temperature,
    };

    if (options.json) {
      body.response_format = { type: "json_object" };
    }

    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const data = await res.json();
    if (!res.ok) throw new Error(`OpenAI error: ${JSON.stringify(data)}`);
    return data.choices?.[0]?.message?.content || "";
  }

  if (!env.ANTHROPIC_API_KEY) throw new Error("Missing ANTHROPIC_API_KEY");

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.CLAUDE_MODEL || "claude-3-5-haiku-20241022",
      max_tokens: maxTokens,
      temperature,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error(`Anthropic error: ${JSON.stringify(data)}`);
  return data.content?.[0]?.text || "";
}

function parseJsonFromText(text) {
  let cleaned = (text || "").trim();
  cleaned = cleaned.replace(/^```json\s*/i, "").replace(/^```\s*/i, "");
  cleaned = cleaned.replace(/```$/i, "").trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  return JSON.parse(cleaned);
}

async function createDestinationRecord(env, destination, data, nowIso) {
  const dbId = getDatabaseId(env, destination);
  const props = buildDestinationProps(destination, data, nowIso);
  const page = await createNotionPage(env, dbId, props);
  const name = data?.name || "Untitled";
  return { id: page.id, url: page.url, name };
}

function buildDestinationProps(destination, data, nowIso) {
  switch (destination) {
    case "people":
      return buildPeopleProps(data, nowIso);
    case "projects":
      return buildProjectsProps(data, nowIso);
    case "ideas":
      return buildIdeasProps(data, nowIso);
    case "admin":
      return buildAdminProps(data, nowIso);
    default:
      throw new Error(`Unknown destination: ${destination}`);
  }
}

function buildPeopleProps(data, nowIso) {
  const props = {
    Name: titleProp(data.name || "Untitled"),
    "Last Touched": dateProp(nowIso),
  };
  if (data.context) props.Context = richTextProp(data.context);
  if (data.follow_ups) props["Follow-ups"] = richTextProp(data.follow_ups);

  const dueDate = normalizeDate(data.due_date);
  if (dueDate) props["Due Date"] = dateProp(dueDate);

  const tags = normalizeTags(data.tags);
  if (tags.length) props.Tags = multiSelectProp(tags);

  return props;
}

function buildProjectsProps(data, nowIso) {
  const props = {
    Name: titleProp(data.name || "Untitled"),
    "Last Touched": dateProp(nowIso),
  };

  const status = normalizeProjectStatus(data.status);
  if (status) props.Status = selectProp(status);
  if (data.next_action) props["Next Action"] = richTextProp(data.next_action);
  if (data.notes) props.Notes = richTextProp(data.notes);

  const dueDate = normalizeDate(data.due_date);
  if (dueDate) props["Due Date"] = dateProp(dueDate);

  const tags = normalizeTags(data.tags);
  if (tags.length) props.Tags = multiSelectProp(tags);

  return props;
}

function buildIdeasProps(data, nowIso) {
  const props = {
    Name: titleProp(data.name || "Untitled"),
    "Last Touched": dateProp(nowIso),
  };

  if (data.one_liner) props["One-Liner"] = richTextProp(data.one_liner);
  if (data.notes) props.Notes = richTextProp(data.notes);

  const dueDate = normalizeDate(data.due_date);
  if (dueDate) props["Due Date"] = dateProp(dueDate);

  const tags = normalizeTags(data.tags);
  if (tags.length) props.Tags = multiSelectProp(tags);

  return props;
}

function buildAdminProps(data, nowIso) {
  const props = {
    Name: titleProp(data.name || "Untitled"),
    Status: selectProp("Todo"),
    Created: dateProp(nowIso),
  };

  const dueDate = normalizeDate(data.due_date);
  if (dueDate) props["Due Date"] = dateProp(dueDate);
  if (data.notes) props.Notes = richTextProp(data.notes);

  return props;
}

function normalizeProjectStatus(status) {
  if (!status) return null;
  const value = status.toLowerCase();
  const map = {
    active: "Active",
    waiting: "Waiting",
    blocked: "Blocked",
    someday: "Someday",
    done: "Done",
  };
  return map[value] || "Active";
}

function normalizeTags(tags) {
  if (!tags) return [];
  if (Array.isArray(tags)) {
    return tags.map((tag) => String(tag).trim()).filter(Boolean);
  }
  if (typeof tags === "string") {
    return tags
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeDate(value) {
  if (!value) return null;
  if (value instanceof Date) return formatDate(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) return formatDate(parsed);
  }
  return null;
}

function buildTimeContext(env) {
  const timeZone = env.USER_TIMEZONE || "Europe/Istanbul";
  const now = new Date();
  const localDate = formatDateInTimeZone(now, timeZone);
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(now);
  return `Today is ${localDate} (${weekday}) in ${timeZone}.`;
}

function formatDateInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function formatDate(date) {
  return date.toISOString().slice(0, 10);
}

function getDatabaseId(env, destination) {
  if (destination === "people") return env.NOTION_DB_PEOPLE;
  if (destination === "projects") return env.NOTION_DB_PROJECTS;
  if (destination === "ideas") return env.NOTION_DB_IDEAS;
  if (destination === "admin") return env.NOTION_DB_ADMIN;
  throw new Error("Missing database id for destination");
}

async function createInboxLog(env, input) {
  const props = {
    "Original Text": titleProp(input.originalText || ""),
    "Filed To": selectProp(input.filedTo || "Needs Review"),
    "Destination Name": richTextProp(input.destinationName || ""),
    "Destination URL": input.destinationUrl ? { url: input.destinationUrl } : undefined,
    Confidence: Number.isFinite(input.confidence) ? { number: input.confidence } : undefined,
    Status: selectProp(input.status || "Needs Review"),
    Created: dateProp(input.nowIso || new Date().toISOString()),
    "Slack Thread TS": richTextProp(input.threadTs || ""),
    "Notion Record ID": input.recordId ? richTextProp(input.recordId) : undefined,
  };

  const cleanedProps = removeUndefined(props);
  await createNotionPage(env, env.NOTION_DB_INBOX_LOG, cleanedProps);
}

function removeUndefined(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([, value]) => value !== undefined)
  );
}

async function findInboxLogByThreadTs(env, threadTs) {
  const results = await queryNotionDatabase(env, env.NOTION_DB_INBOX_LOG, {
    property: "Slack Thread TS",
    rich_text: { equals: threadTs },
  }, 1);

  return results[0] || null;
}

async function createNotionPage(env, databaseId, properties) {
  const res = await notionRequest(env, "https://api.notion.com/v1/pages", {
    method: "POST",
    body: JSON.stringify({
      parent: { database_id: databaseId },
      properties,
    }),
  });

  return res;
}

async function updateNotionPage(env, pageId, properties) {
  const res = await notionRequest(env, `https://api.notion.com/v1/pages/${pageId}`, {
    method: "PATCH",
    body: JSON.stringify({ properties }),
  });

  return res;
}

async function archiveNotionPage(env, pageId) {
  return notionRequest(env, `https://api.notion.com/v1/pages/${pageId}`, {
    method: "PATCH",
    body: JSON.stringify({ archived: true }),
  });
}

async function queryNotionDatabase(env, databaseId, filter, pageSize) {
  const body = { page_size: pageSize || 10 };
  if (filter) body.filter = filter;

  const res = await notionRequest(env, `https://api.notion.com/v1/databases/${databaseId}/query`, {
    method: "POST",
    body: JSON.stringify(body),
  });

  return res.results || [];
}

async function notionRequest(env, url, options) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      "Content-Type": "application/json",
      "Notion-Version": NOTION_VERSION,
      ...(options.headers || {}),
    },
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Notion error: ${JSON.stringify(data)}`);
  }

  return data;
}

function titleProp(value) {
  return { title: [{ text: { content: value } }] };
}

function richTextProp(value) {
  if (!value) return { rich_text: [] };
  return { rich_text: [{ text: { content: value } }] };
}

function selectProp(value) {
  return { select: { name: value } };
}

function multiSelectProp(values) {
  return { multi_select: values.map((value) => ({ name: value })) };
}

function dateProp(value) {
  return { date: { start: value } };
}

function getTitleText(property) {
  return property?.title?.[0]?.plain_text || "";
}

function getRichText(property) {
  return property?.rich_text?.[0]?.plain_text || "";
}

async function sendSlackReply(env, threadTs, text) {
  return slackApi(env, "chat.postMessage", {
    channel: env.SLACK_CHANNEL_ID,
    text,
    thread_ts: threadTs,
    unfurl_links: false,
    unfurl_media: false,
  });
}

async function sendDigest(env, text) {
  if (!env.SLACK_CHANNEL_ID) return;

  return slackApi(env, "chat.postMessage", {
    channel: env.SLACK_CHANNEL_ID,
    text,
    unfurl_links: false,
    unfurl_media: false,
  });
}

async function slackApi(env, method, payload) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Slack error: ${JSON.stringify(data)}`);
  }

  return data;
}

async function verifySlackSignature(request, signingSecret, rawBody) {
  if (!signingSecret) return false;

  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  if (!timestamp || !signature) return false;

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > 60 * 5) return false;

  const base = `v0:${timestamp}:${rawBody}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(base)
  );

  const expected = `v0=${toHex(signed)}`;
  return safeCompare(expected, signature);
}

function safeCompare(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function buildDailyContext(projects, people, admin) {
  let context = "ACTIVE PROJECTS:\n";
  projects.forEach((p, i) => {
    const name = p.properties?.Name?.title?.[0]?.plain_text || "Untitled";
    const status = p.properties?.Status?.select?.name || "Unknown";
    const nextAction = p.properties?.["Next Action"]?.rich_text?.[0]?.plain_text || "None specified";
    context += `${i + 1}. ${name}\n`;
    context += `   Status: ${status}\n`;
    context += `   Next Action: ${nextAction}\n\n`;
  });

  context += "\nPEOPLE TO FOLLOW UP WITH:\n";
  people.forEach((p, i) => {
    const name = p.properties?.Name?.title?.[0]?.plain_text || "Unknown";
    const followUp = p.properties?.["Follow-ups"]?.rich_text?.[0]?.plain_text || "None";
    context += `${i + 1}. ${name}\n`;
    context += `   Follow-up: ${followUp}\n\n`;
  });

  context += "\nTASKS DUE:\n";
  admin.forEach((a, i) => {
    const name = a.properties?.Name?.title?.[0]?.plain_text || "Untitled";
    const due = a.properties?.["Due Date"]?.date?.start || "No date";
    context += `${i + 1}. ${name}\n`;
    context += `   Due: ${due}\n\n`;
  });

  return context;
}

function buildTomorrowContext(adminTasks, projects, ideas, people, tomorrow) {
  let context = `=== ITEMS DUE TOMORROW (${tomorrow}) ===\n\n`;
  let totalItems = adminTasks.length + projects.length + ideas.length + people.length;

  if (totalItems === 0) {
    context += "No items due tomorrow.\n";
    return context;
  }

  if (adminTasks.length > 0) {
    context += "ADMIN TASKS:\n";
    adminTasks.forEach((a, i) => {
      const name = a.properties?.Name?.title?.[0]?.plain_text || "Untitled";
      const notes = a.properties?.Notes?.rich_text?.[0]?.plain_text || "";
      context += `${i + 1}. ${name}\n`;
      if (notes) context += `   Notes: ${notes}\n`;
      context += "\n";
    });
  }

  if (projects.length > 0) {
    context += "PROJECTS:\n";
    projects.forEach((p, i) => {
      const name = p.properties?.Name?.title?.[0]?.plain_text || "Untitled";
      const nextAction = p.properties?.["Next Action"]?.rich_text?.[0]?.plain_text || "None specified";
      const status = p.properties?.Status?.select?.name || "Unknown";
      context += `${i + 1}. ${name} [${status}]\n`;
      context += `   Next Action: ${nextAction}\n\n`;
    });
  }

  if (ideas.length > 0) {
    context += "IDEAS:\n";
    ideas.forEach((idea, i) => {
      const name = idea.properties?.Name?.title?.[0]?.plain_text || "Untitled";
      const oneLiner = idea.properties?.["One-Liner"]?.rich_text?.[0]?.plain_text || "";
      context += `${i + 1}. ${name}\n`;
      if (oneLiner) context += `   ${oneLiner}\n`;
      context += "\n";
    });
  }

  if (people.length > 0) {
    context += "PEOPLE TO CONTACT:\n";
    people.forEach((p, i) => {
      const name = p.properties?.Name?.title?.[0]?.plain_text || "Unknown";
      const followUp = p.properties?.["Follow-ups"]?.rich_text?.[0]?.plain_text || "";
      context += `${i + 1}. ${name}\n`;
      if (followUp) context += `   Follow-up: ${followUp}\n`;
      context += "\n";
    });
  }

  return context;
}

function buildWeeklyContext(inboxLog, projects) {
  let context = "=== ITEMS CAPTURED THIS WEEK ===\n\n";

  inboxLog.forEach((item, i) => {
    const originalText = item.properties?.["Original Text"]?.title?.[0]?.plain_text || "No text";
    const filedTo = item.properties?.["Filed To"]?.select?.name || "Unknown";
    const destName = item.properties?.["Destination Name"]?.rich_text?.[0]?.plain_text || "";
    const status = item.properties?.Status?.select?.name || "";

    context += `${i + 1}. [${filedTo}] ${destName || originalText.substring(0, 50)}\n`;
    if (status === "Needs Review") {
      context += "   ⚠️ NEEDS REVIEW\n";
    }
    context += "\n";
  });

  context += "\n=== ACTIVE PROJECTS STATUS ===\n\n";

  projects.forEach((p, i) => {
    const name = p.properties?.Name?.title?.[0]?.plain_text || "Untitled";
    const status = p.properties?.Status?.select?.name || "Unknown";
    const nextAction = p.properties?.["Next Action"]?.rich_text?.[0]?.plain_text || "None specified";

    context += `${i + 1}. ${name}\n`;
    context += `   Status: ${status}\n`;
    context += `   Next: ${nextAction}\n\n`;
  });

  const categoryCounts = {};
  inboxLog.forEach((item) => {
    const cat = item.properties?.["Filed To"]?.select?.name || "Unknown";
    categoryCounts[cat] = (categoryCounts[cat] || 0) + 1;
  });

  context += "\n=== CAPTURE SUMMARY ===\n";
  for (const [cat, count] of Object.entries(categoryCounts)) {
    context += `${cat}: ${count}\n`;
  }

  return { context, totalCaptures: inboxLog.length };
}

const CLASSIFICATION_PROMPT = (input, timeContext) => `You are a classification system for a personal knowledge management system. Your job is to analyze the user's captured thought and return structured JSON.

INPUT:
${input}

TIME CONTEXT:
${timeContext}

INSTRUCTIONS:
1. Determine which category this belongs to:
   - "people" - information about a person, relationship update, something someone said
   - "projects" - a project, task with multiple steps, ongoing work
   - "ideas" - a thought, insight, concept, something to explore later
   - "admin" - a simple errand, one-off task, something with a due date

2. Extract the relevant fields based on category

3. Assign a confidence score (0.0 to 1.0):
   - 0.9-1.0: Very clear category, obvious classification
   - 0.7-0.89: Fairly confident, good match
   - 0.5-0.69: Uncertain, could be multiple categories
   - Below 0.5: Very unclear, needs human review

4. If confidence is below 0.6, set destination to "needs_review"

OUTPUT FORMAT (return ONLY this JSON, no other text):

For PEOPLE:
{
  "destination": "people",
  "confidence": 0.85,
  "data": {
    "name": "Person's Name",
    "context": "How you know them or their role",
    "follow_ups": "Things to remember for next time",
    "due_date": "2024-01-15 or null if not specified",
    "tags": ["work", "friend"]
  }
}

For PROJECTS:
{
  "destination": "projects",
  "confidence": 0.85,
  "data": {
    "name": "Project Name",
    "status": "active",
    "next_action": "Specific next action to take",
    "due_date": "2024-01-15 or null if not specified",
    "notes": "Additional context",
    "tags": ["work"]
  }
}

For IDEAS:
{
  "destination": "ideas",
  "confidence": 0.85,
  "data": {
    "name": "Idea Title",
    "one_liner": "Core insight in one sentence",
    "due_date": "2024-01-15 or null if not specified",
    "notes": "Elaboration if provided",
    "tags": ["product"]
  }
}

For ADMIN:
{
  "destination": "admin",
  "confidence": 0.85,
  "data": {
    "name": "Task name",
    "due_date": "2024-01-15 or null if not specified",
    "notes": "Additional context"
  }
}

For UNCLEAR (confidence below 0.6):
{
  "destination": "needs_review",
  "confidence": 0.45,
  "data": {
    "original_text": "The original message",
    "possible_categories": ["projects", "admin"],
    "reason": "Could be a project or a simple task"
  }
}

RULES:
- "next_action" must be specific and executable. "Work on website" is bad. "Email Sarah to confirm deadline" is good.
- If a person's name is mentioned, consider if this is really about that person or about a project/task involving them
- Status options for projects: Active, Waiting, Blocked, Someday (case-insensitive is ok)
- Use TIME CONTEXT to interpret relative dates like "this Wednesday" or "next week"
- If a date is ambiguous or missing, set "due_date" to null (do not guess a year)
- Extract dates when mentioned and format as YYYY-MM-DD
- If no clear tags apply, use an empty array []
- Always return valid JSON with no markdown formatting
`;

const FORCED_CLASSIFICATION_PROMPT = (text, destination, timeContext) => `Extract structured data from this text for a ${destination} record.

TEXT:
${text}

CATEGORY: ${destination}

TIME CONTEXT:
${timeContext}

Return ONLY JSON matching this structure:

RULES:
- Use TIME CONTEXT to interpret relative dates (e.g. "this Wednesday")
- If a date is ambiguous or missing, set "due_date" to null

For "people":
{"name": "...", "context": "...", "follow_ups": "...", "due_date": null, "tags": []}

For "projects":
{"name": "...", "status": "active", "next_action": "...", "due_date": null, "notes": "...", "tags": []}

For "ideas":
{"name": "...", "one_liner": "...", "due_date": null, "notes": "...", "tags": []}

For "admin":
{"name": "...", "due_date": null, "notes": "..."}
`;

const DAILY_DIGEST_PROMPT = (context, today) => `You are a personal productivity assistant. Generate a concise daily digest based on the following data.

${context}

TODAY'S DATE: ${today}

INSTRUCTIONS:
Create a digest with EXACTLY this format. Keep it under 150 words total.

---

☀️ **Good morning!**

**🎯 Top 3 Actions Today:**
1. [Most important/urgent action from projects or admin]
2. [Second priority]
3. [Third priority]

**👥 People to Connect With:**
- [Person name]: [Brief follow-up reminder]

**⚠️ Watch Out For:**
[One thing that might be stuck, overdue, or getting neglected]

**💪 One Small Win to Notice:**
[Something positive or progress made, or encouraging thought]

---

RULES:
- Be specific and actionable, not motivational
- Prioritize overdue items and concrete next actions
- If there's nothing in a section, omit it entirely
- Keep language direct and practical
- Don't add explanations or commentary outside the format
`;

const WEEKLY_REVIEW_PROMPT = (context, totalCaptures) => `You are a personal productivity assistant conducting a weekly review. Analyze the following data and generate an insightful summary.

${context}

TOTAL CAPTURES THIS WEEK: ${totalCaptures}

INSTRUCTIONS:
Create a weekly review with EXACTLY this format. Keep it under 250 words total.

---

📅 **Week in Review**

**📊 Quick Stats:**
- Items captured: [number]
- Breakdown: [x people, y projects, z ideas, w admin]

**🎯 What Moved Forward:**
- [Project or area that made progress]
- [Another win or completion]

**🔴 Open Loops (needs attention):**
1. [Something blocked, stalled, or waiting too long]
2. [Another concern]

**💡 Patterns I Notice:**
[One observation about themes, recurring topics, or where energy is going]

**📌 Suggested Focus for Next Week:**
1. [Specific action for highest priority item]
2. [Second priority]
3. [Third priority]

**🔧 Items Needing Review:**
[List any items still marked "Needs Review" or flag if none]

---

RULES:
- Be analytical, not motivational
- Call out projects that haven't had action in over a week
- Note if capture volume was unusually high or low
- Suggest concrete next actions, not vague intentions
- If something looks stuck, say so directly
- Keep language concise and actionable
`;

const TOMORROW_VIEW_PROMPT = (context, tomorrow) => `You are a personal productivity assistant. Generate a quick preview of tomorrow's scheduled items.

${context}

TOMORROW'S DATE: ${tomorrow}

INSTRUCTIONS:
Create a tomorrow preview with EXACTLY this format. Keep it under 150 words total.

---

📆 **Tomorrow (${tomorrow})**

**📋 Due Tomorrow:**
- [Category] Item name
- [Category] Item name
(or "Nothing scheduled for tomorrow" if empty)

**🎯 Suggested Focus:**
[1-2 most important things to prioritize]

---

RULES:
- List ALL items due tomorrow, grouped by category (Admin, Projects, Ideas, People)
- Use format: [Category] Item name
- If nothing is due, say "Nothing scheduled for tomorrow"
- Suggest focus based on what seems most important or time-sensitive
- Keep it brief and actionable
- Don't add extra commentary
`;
