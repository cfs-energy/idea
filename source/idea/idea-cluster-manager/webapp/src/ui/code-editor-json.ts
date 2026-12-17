// Where a JSON document stops parsing, for the editor's Errors pane (the Ace JSON worker's job before).
// Loaded with the editor. JSON.parse says what is wrong; V8 doesn't always say where, so the
// position comes from its message when present and otherwise from the Lezer JSON parse tree.
import {jsonLanguage} from '@codemirror/lang-json';

export interface JsonProblem {message: string; line: number; column: number}

export function jsonProblem(text: string): JsonProblem | null {
    if (!text.trim()) return null;
    try {
        JSON.parse(text);
        return null;
    } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const message = raw.replace(/^JSON\.parse: /, '').replace(/ (?:in JSON )?at (?:position \d+|line \d+ column \d+).*$/, '').replace(/, ".*" is not valid JSON$/s, '');
        const lineColumn = /line (\d+) column (\d+)/.exec(raw);
        if (lineColumn) return {message, line: Number(lineColumn[1]), column: Number(lineColumn[2])};
        const position = /position (\d+)/.exec(raw);
        let offset = position ? Number(position[1]) : -1;
        if (offset < 0) {
            jsonLanguage.parser.parse(text).iterate({enter: node => {
                if (offset >= 0) return false;
                if (node.type.isError) offset = node.from;
            }});
        }
        if (offset < 0) offset = text.length;
        const before = text.slice(0, offset).split('\n');
        return {message, line: before.length, column: before[before.length - 1].length + 1};
    }
}
