# Transcript sidecar schema v1

`~/.dsh/transcripts/transcript-YYYY-MM.jsonl` is the append-only source of truth. Each UTF-8 line is one JSON object; a trailing newline separates records. Markdown files under `markdown/` are derived exports and can be regenerated from the sidecar.

## Record shape

```ts
interface TranscriptLine {
  v: 1;
  sessionId: string;
  at: string; // ISO-8601 timestamp
  kind: 'user' | 'assistant' | 'tool' | 'system';
  turn?: number;
  who?: string;
  text: string;
}
```

`who` is commonly the tool name or `reasoning`; `turn` is present when the event supplies a turn number. Unknown properties are tolerated by v1 readers. Writers must not rename or change the meaning of these fields within v1; incompatible changes require a new `v` and an explicit reader migration.

## Persistence and recovery

- A complete event is appended as one JSONL record. The monthly sidecar is append-only; do not rewrite it to update or delete prior events.
- Markdown exports are full-file replacements written with `@dsh-family/kit` `writeFileAtomic`.
- Readers parse records independently. Malformed or torn lines are skipped and counted; valid earlier and later lines remain readable. Consumers should report the skipped count rather than treating a damaged line as an empty transcript.
- Producers and consumers share the default data directory `~/.dsh/transcripts`; a custom `dataPath` must be configured consistently.

The parser and TypeScript record contract live in `src/transcript/line.ts`. `test/store.test.ts` covers torn-line recovery, and `test/wire.test.ts` covers real event-to-sidecar writes and session-dispose Markdown export.
