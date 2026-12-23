import { constants } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import {
    createWriteToolDefinition, formatReadLineRange, generateDiffString, renderDiff,
    type ExtensionAPI, type Theme, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, mixColors, Text, truncateToWidth } from "@earendil-works/pi-tui";

const compactTools = new Set(["read", "grep", "find", "ls", "bash", "edit", "write", "codemode"]);
const home = homedir();
const maxDiffBytes = 128 * 1024;
const maxDiffLines = 1500;
const previewLines = 10;

type WriteDiff = { diff?: string; note?: string };

function canDiff(text: string): boolean {
    return Buffer.byteLength(text) <= maxDiffBytes && !text.includes("\0") && text.split("\n", maxDiffLines + 1).length <= maxDiffLines;
}

async function readBeforeWrite(path: string): Promise<string | undefined> {
    try {
        // Don't block on pipes or accumulate unbounded input from non-regular files.
        const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size > maxDiffBytes) return undefined;
            const data = Buffer.alloc(stat.size + 1);
            let size = 0;
            while (size < data.length) {
                const { bytesRead } = await file.read(data, size, data.length - size, size);
                if (!bytesRead) break;
                size += bytesRead;
            }
            if (size !== stat.size) return undefined;
            return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(0, size));
        } finally {
            await file.close();
        }
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
    }
}

type NestedCall = {
    name: string;
    status: "running" | "ok" | "error" | "cancelled";
    error?: string;
};

function inline(value: unknown, limit = 120): string {
    if (typeof value !== "string") return "";
    const clean = value.slice(0, limit + 1).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
    return value.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

function colorDiff(diff: string, theme: Theme): string {
    const source = diff.split("\n");
    const { toolPendingBg, toolDiffAdded, toolDiffRemoved } = theme.colors;
    // The stock tool backgrounds can both be transparent in terminal themes.
    const addedBg = mixColors(toolPendingBg, toolDiffAdded, 0.28);
    const removedBg = mixColors(toolPendingBg, toolDiffRemoved, 0.28);
    return renderDiff(diff).split("\n").map((line, i) => {
        if (source[i]?.startsWith("+")) return theme.style(line, { bg: addedBg });
        if (source[i]?.startsWith("-")) return theme.style(line, { bg: removedBg });
        return line;
    }).join("\n");
}

function diffPreview(diff: string, expanded: boolean, hint: string, theme: Theme) {
    const clean = diff.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    if (expanded) return new Text(colorDiff(clean, theme), 0, 0);

    const lines = clean.split("\n", previewLines + 1);
    let clipped = lines.length > previewLines;
    const shown = lines.slice(0, previewLines).map((line) => {
        if (line.length <= 200) return line;
        clipped = true;
        return `${line.slice(0, 200)}…`;
    });
    const text = new Text(colorDiff(shown.join("\n"), theme), 0, 0);
    return {
        render(width: number) {
            if (width <= 0) return [];
            const wrapped = text.render(width);
            if (!clipped && wrapped.length <= previewLines) return wrapped;
            return [...wrapped.slice(0, previewLines), truncateToWidth(hint, width)];
        },
        invalidate: () => text.invalidate(),
    };
}

function shortPath(value: unknown): string {
    const path = typeof value === "string" ? value : ".";
    return inline(path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);
}

function oneLine(value: string | (() => string)) {
    return {
        render: (width: number) => width > 0 ? [truncateToWidth(typeof value === "function" ? value() : value, width)] : [],
        invalidate() { },
    };
}

function editLineRange(diff: string, firstChangedLine?: number): string {
    let first = firstChangedLine;
    let last = firstChangedLine;
    let lineShift = 0;
    for (const line of diff.split("\n")) {
        const match = /^([+-]) *([0-9]+) /.exec(line);
        if (!match) continue;
        const lineNumber = Number(match[2]);
        // Added lines are already numbered in the new file; anchor deletions there too.
        const position = match[1] === "+" ? lineNumber : lineNumber + lineShift;
        first = Math.min(first ?? position, position);
        last = Math.max(last ?? position, position);
        lineShift += match[1] === "+" ? 1 : -1;
    }
    return first === undefined ? "" : `:${first}${last !== first ? `-${last}` : ""}`;
}

function describe(name: string, args: Record<string, unknown> | undefined): string {
    if (name === "bash") return inline(args?.command);
    if (name === "grep" || name === "find") {
        const pattern = inline(args?.pattern, 64);
        return pattern ? `${pattern} · ${shortPath(args?.path)}` : "";
    }
    return name === "codemode" ? "" : shortPath(args?.path ?? args?.file_path);
}

export default function (pi: ExtensionAPI) {
    const write = createWriteToolDefinition(process.cwd());
    pi.registerTool({
        ...write,
        async execute(id, args, signal, onUpdate, ctx) {
            if (ctx.mode !== "tui") return write.execute(id, args, signal, onUpdate, ctx);
            let before: string | undefined;
            const tool = createWriteToolDefinition(ctx.cwd, {
                operations: {
                    mkdir: async (path) => { await mkdir(path, { recursive: true }); },
                    async writeFile(path, content) {
                        // This runs inside Pi's file mutation queue, using the actual resolved path.
                        if (canDiff(content)) before = await readBeforeWrite(path);
                        signal?.throwIfAborted();
                        await writeFile(path, content, "utf8");
                    },
                },
            });
            const result = await tool.execute(id, args, signal, onUpdate, ctx);
            let details: WriteDiff = { note: "Saved · diff unavailable" };
            if (before !== undefined && canDiff(before)) {
                const { diff } = generateDiffString(before, args.content, 3);
                details = diff ? { diff } : { note: "Saved · no text changes" };
            }
            return { ...result, details: { minimalWrite: details } };
        },
    });

    pi.registerToolRenderer((name, next): ToolRenderers | undefined => {
        const native = next();
        if (!compactTools.has(name)) return native;

        return {
            renderShell: "self",
            renderCall(args, theme, ctx) {
                // In self-shell mode, two empty slots hide the entire failed row.
                if (name === "edit" && !ctx.isPartial && ctx.isError) return new Container();
                if (ctx.expanded && native?.renderCall && name !== "edit" && (name !== "write" || ctx.isPartial)) {
                    // The compact and native renderers expect different component types.
                    return native.renderCall(args, theme, { ...ctx, lastComponent: undefined });
                }
                // Once a batch settles, the result slot draws its one-line summary.
                if (name === "codemode" && !ctx.isPartial) return new Container();
                const title = theme.fg("toolTitle", theme.bold(name === "bash" ? "$" : name));
                const description = describe(name, args);
                const header = description ? `${title} ${theme.fg("muted", description)}` : title;
                if (name === "read") {
                    const range = formatReadLineRange(args?.offset, args?.limit);
                    return oneLine(range ? header + theme.fg("warning", range) : header);
                }
                if (name === "edit") {
                    // Pi builds the call slot first, then renders the result, then draws both.
                    return oneLine(() => {
                        const range = ctx.state.editLineRange;
                        return typeof range === "string" && range ? header + theme.fg("warning", range) : header;
                    });
                }
                return oneLine(header);
            },
            renderResult(result, options, theme, ctx) {
                if (name === "edit" && !options.isPartial && ctx.isError) return new Container();
                if ((name === "edit" || name === "write") && !options.isPartial) {
                    if (!ctx.isError) {
                        const details = (name === "edit" ? result.details : result.details?.minimalWrite) as (WriteDiff & { firstChangedLine?: number }) | undefined;
                        if (name === "edit") {
                            ctx.state.editLineRange = details?.diff ? editLineRange(details.diff, details.firstChangedLine) : "";
                        }
                        if (details?.diff) return diffPreview(details.diff, options.expanded, ctx.keyHint("app.tools.expand", "for full diff"), theme);
                        if (name === "edit") return oneLine(theme.fg("muted", "Edit applied"));
                        if (details?.note) return oneLine(theme.fg("muted", details.note));
                        // Old sessions didn't capture the previous content: don't invent a diff.
                        const content = ctx.args?.content;
                        if (options.expanded && typeof content === "string") {
                            return new Text(content.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""), 0, 0);
                        }
                        return oneLine(theme.fg("muted", "Saved · diff unavailable"));
                    }
                }
                if (options.expanded && native?.renderResult) {
                    return native.renderResult(result, options, theme, { ...ctx, lastComponent: undefined });
                }
                if (options.isPartial) return new Container();
                const calls = name === "codemode" ? (result.details?.calls as NestedCall[] | undefined) ?? [] : [];
                if (ctx.isError || calls.some((call) => call.status === "error" || call.status === "cancelled")) {
                    if (name !== "codemode" && native?.renderResult) {
                        return native.renderResult(result, options, theme, { ...ctx, lastComponent: undefined });
                    }
                    const failed = calls.filter((call) => call.status === "error" || call.status === "cancelled");
                    const nested = failed.slice(0, 3).map((call) => `${call.name}: ${inline(call.error ?? call.status)}`);
                    const messages = result.content.flatMap((item) => item.type === "text" ? [item.text] : []);
                    const last = messages.join("\n").trim().split("\n").at(-1);
                    const hint = ctx.keyHint("app.tools.expand", "for details");
                    const title = name === "codemode" ? "codemode: " : "";
                    const message = nested.join(" · ") || inline(last) || "Tool failed";
                    return oneLine(`${theme.fg("error", `${title}${message}`)} ${hint}`);
                }
                if (name === "codemode") {
                    const names = [...new Set(calls.map((call) => inline(call.name, 32)))].filter(Boolean);
                    const summary = calls.length ? ` · ${calls.length} calls (${names.join(", ")})` : "";
                    return oneLine(`${theme.fg("toolTitle", theme.bold("codemode"))}${theme.fg("muted", summary)}`);
                }
                if (options.expanded) {
                    return new Text(result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n"), 0, 0);
                }
                return new Container();
            },
        };
    });

    pi.on("before_agent_start", (event, ctx) => {
        if (ctx.mode !== "tui") return;
        event.systemPromptOptions.promptGuidelines.push(
            "Use edit as a direct tool call, not inside codemode, so the user can see the native file diff. Use write directly for new files or complete rewrites.",
        );
    });
}
