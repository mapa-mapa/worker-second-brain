# Slack to Notion Worker

This Cloudflare Worker receives Slack Events, classifies messages with an LLM, writes records to Notion databases, and can post daily/weekly/tomorrow digests back to Slack.

## Open source safe setup
- Keep secrets in environment variables only.
- Use `.env` or `.dev.vars` locally (both are gitignored).
- Use `wrangler secret put` or the Cloudflare dashboard for production secrets.

## Files
- `worker.public.js` is the open-source copy you can share.
- `worker.js` is your local working copy.

## Environment variables
Required for Slack:
- `SLACK_SIGNING_SECRET`
- `SLACK_BOT_TOKEN`
- `SLACK_CHANNEL_ID`

Required for Notion:
- `NOTION_TOKEN`
- `NOTION_DB_INBOX_LOG`
- `NOTION_DB_PROJECTS`
- `NOTION_DB_PEOPLE`
- `NOTION_DB_IDEAS`
- `NOTION_DB_ADMIN`

Required for LLM (pick one provider):
- `LLM_PROVIDER` (anthropic or openai)
- `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`

Optional:
- `OPENAI_MODEL` (default: gpt-4o-mini)
- `CLAUDE_MODEL` (default: claude-3-5-haiku-20241022)
- `USER_TIMEZONE` (default: Europe/Istanbul)
- `DAILY_CRON` (default: 0 12 * * *)
- `WEEKLY_CRON` (default: 0 22 * * 0)
- `ARCHIVE_ON_FIX` (true or false)
