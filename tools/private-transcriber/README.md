# Private transcription worker

Run main.mjs as an Agent worker in stay mode on the Impetix server. It needs Node 22+, FFmpeg and the signed-in Antigravity CLI. It defaults to Gemini Hydrogen Low. A worker manifest with a configured GROQ_API_KEY enables Whisper fallback. Fallback has no speaker diarization or translation and is flagged for review.

The server inbox is ~/.local/share/agent-node/private-transcriber/inbox. Copy audio to a temporary filename on that filesystem, then rename it into the inbox with its audio extension. The worker watches for arrivals and reconciles the inbox on startup. It retries failed items with backoff and archives results by audio SHA-256. Worker events contain only that ID.

Read archive/<sha256>.json for the untouched spoken text, English gloss, speaker turns and segment offsets. Speaker labels are local to the segment. An operator must verify identities and joins across segment boundaries. Audio and transcripts remain on the server apart from the configured transcription provider.

For erasure, first stop the worker and confirm the exact ID and source file. Create an empty archive/<sha256>.deleted marker, remove the matching inbox copies and archive/<sha256>.json, and restart the worker. The marker prevents a replay of the same bytes from recreating the transcript. The source recorder and any backups need separate handling.

Phone upload, contact attribution, meeting acquisition and memory/task filing are separate integrations. The inbox accepts audio from any of these sources once an authorized connector delivers it.
