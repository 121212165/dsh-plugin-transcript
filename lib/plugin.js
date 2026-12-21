import Schema from '@deepseek-ai/schemastery';
import { TranscriptStore, markdownFileName } from './transcript/store.js';
import { toLine } from './transcript/line.js';
import { textFromContent, textFromStream, renderTranscript, countWords } from './transcript/render.js';
export const name = 'transcript';
export const inject = ['commands', 'llm', 'sessions'];
export const Config = Schema.object({
    enabled: Schema.boolean().default(true),
    dataDir: Schema.string().default(''),
    captureTools: Schema.boolean().default(true),
    captureReasoning: Schema.boolean().default(false),
});
export function apply(ctx, config) {
    const log = ctx.logger('transcript');
    if (!config.enabled)
        return void log.info('disabled by config');
    const store = new TranscriptStore(config.dataDir);
    const titleBySession = new Map();
    const lastUserText = new Map();
    const lastTurnEndKind = new Map();
    const errorReason = (error) => {
        const code = error?.code;
        if (code === 'EEXIST' || code === 'ENOTDIR')
            return '目标路径被同名文件占用，无法作为目录使用';
        if (code === 'EACCES' || code === 'EPERM')
            return '没有读写权限';
        return error instanceof Error ? error.message : String(error);
    };
    const sessionIdOf = (agent) => {
        const value = agent;
        return String(value?.session?.id ?? value?.id ?? 'session');
    };
    const append = (sessionId, entry) => {
        try {
            store.append(toLine({ sessionId, ...entry }));
        }
        catch (error) {
            log.warn(`transcript append failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    };
    ctx.on('session/event', (session, event) => {
        const sessionId = String(session.id ?? 'session');
        const at = new Date().toISOString();
        const loose = event;
        if (loose.type === 'session/title') {
            const title = loose.data?.title;
            if (typeof title === 'string')
                titleBySession.set(sessionId, title);
            return;
        }
        if (loose.type === 'turn/end') {
            const reason = event.data?.reason?.kind;
            if (typeof reason === 'string')
                lastTurnEndKind.set(sessionId, reason);
            return;
        }
        if (event.type === 'user/message') {
            const data = event.data;
            const text = textFromContent(data?.content);
            if (!text)
                return;
            // per-turn runtime snapshots, model-selection notices and system reminders
            // are context plumbing, not user intent. Payloads without `source` keep the
            // legacy text filters for older hosts/fixtures.
            const sourceKind = data?.source?.kind;
            if (typeof sourceKind === 'string' && sourceKind !== 'user')
                return;
            if (text.startsWith('<system-reminder>') || text.startsWith('Current runtime context'))
                return;
            // Only drop an identical prompt when it is a re-issue after a failed turn
            // (route failover replays the same user text). A deliberate repeated
            // prompt after a completed turn is real user history and must be kept.
            const ended = lastTurnEndKind.get(sessionId);
            const replay = ended !== undefined && ended !== 'completed' && lastUserText.get(sessionId) === text;
            lastTurnEndKind.delete(sessionId);
            if (replay)
                return;
            lastUserText.set(sessionId, text);
            append(sessionId, { kind: 'user', at, text });
            return;
        }
        if (event.type === 'assistant/message') {
            const data = event.data;
            // the settled message's content blocks are authoritative (verified against
            // the installed agent-loop: createAssistantMessage({content})); stream
            // frames stay as fallback for adapters that omit message
            let body = '';
            let reasoning = '';
            if (data?.message?.content) {
                body = textFromContent(data.message.content);
            }
            else {
                const extracted = textFromStream(data?.stream);
                body = extracted.body;
                reasoning = extracted.reasoning;
            }
            const turn = typeof data?.turn === 'number' ? data.turn : undefined;
            if (config.captureReasoning && reasoning)
                append(sessionId, { kind: 'system', at, turn, who: 'reasoning', text: reasoning });
            if (body)
                append(sessionId, { kind: 'assistant', at, turn, text: body });
            return;
        }
        if (event.type === 'tool/call' && config.captureTools) {
            const data = event.data;
            if (typeof data?.name === 'string') {
                const preview = data.arguments === undefined
                    ? ''
                    : (typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments)).slice(0, 500);
                append(sessionId, { kind: 'tool', at, who: data.name, text: preview, turn: typeof data.turn === 'number' ? data.turn : undefined });
            }
        }
    });
    // flush a markdown render when a session goes away, so archives exist without a manual command
    ctx.on('session/disposed', (session) => {
        const sessionId = String(session.id ?? '');
        try {
            const { lines, skipped } = store.readSessionWithStats(sessionId);
            if (!lines.length)
                return;
            const entries = lines.map((line) => ({ kind: line.kind, at: line.at, turn: line.turn, who: line.who, text: line.text }));
            const file = store.writeMarkdown(markdownFileName(sessionId), renderTranscript(entries, { sessionId, title: titleBySession.get(sessionId), skipped }));
            log.info(`transcript flushed -> ${file}`);
        }
        catch (error) {
            log.warn(`transcript flush failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    });
    ctx.commands.register({
        name: 'transcript',
        description: '当前会话的转录状态（条数、字数、文件位置）',
        handler: ({ agent }) => {
            const sessionId = sessionIdOf(agent);
            try {
                const { lines, skipped } = store.readSessionWithStats(sessionId);
                const text = lines.map((line) => line.text).join('\n');
                const words = countWords(text);
                const skippedNote = skipped > 0 ? `（另跳过 ${skipped} 行无法解析的转录）` : '';
                return {
                    kind: 'success',
                    text: `会话 ${sessionId.slice(0, 8)}… 已记录 ${lines.length} 条（${words.cjk} 中文字符 / ${words.chars} 总字符）${skippedNote}。JSONL: ${store.fileFor(lines[0]?.at ?? new Date().toISOString())}。/transcript-export 渲染为 Markdown。`,
                };
            }
            catch (error) {
                return { kind: 'error', text: `无法读取转录目录（${store.dataDir}）：${errorReason(error)}。` };
            }
        },
    });
    ctx.commands.register({
        name: 'transcript-export',
        description: '把当前会话转录渲染为 Markdown 并写出',
        handler: ({ agent }) => {
            const sessionId = sessionIdOf(agent);
            let lines;
            let skipped = 0;
            try {
                const read = store.readSessionWithStats(sessionId);
                lines = read.lines;
                skipped = read.skipped;
            }
            catch (error) {
                return { kind: 'error', text: `无法读取转录目录（${store.dataDir}）：${errorReason(error)}。` };
            }
            if (!lines.length)
                return { kind: 'error', text: '当前会话还没有可导出的转录。' };
            const entries = lines.map((line) => ({ kind: line.kind, at: line.at, turn: line.turn, who: line.who, text: line.text }));
            try {
                const file = store.writeMarkdown(markdownFileName(sessionId), renderTranscript(entries, { sessionId, title: titleBySession.get(sessionId), skipped }));
                const skippedNote = skipped > 0 ? `（另跳过 ${skipped} 行无法解析的转录）` : '';
                return { kind: 'success', text: `已写出 -> ${file}${skippedNote}` };
            }
            catch (error) {
                return { kind: 'error', text: `无法写出 Markdown（${store.markdownDir}）：${errorReason(error)}。` };
            }
        },
    });
    log.info(`mounted · dataDir=${store.dataDir}`);
}
//# sourceMappingURL=plugin.js.map