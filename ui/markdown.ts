import DOMPurify from "dompurify";
import { Marked } from "marked";
import katex from "katex";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import fortran from "highlight.js/lib/languages/fortran";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import js from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import latex from "highlight.js/lib/languages/latex";
import makefile from "highlight.js/lib/languages/makefile";
import md from "highlight.js/lib/languages/markdown";
import matlab from "highlight.js/lib/languages/matlab";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import ts from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
for (const [n, l] of Object.entries({
  bash,
  c,
  cpp,
  css,
  diff,
  fortran,
  go,
  ini,
  java,
  javascript: js,
  json,
  latex,
  makefile,
  markdown: md,
  matlab,
  python,
  rust,
  sql,
  swift,
  typescript: ts,
  xml,
  yaml,
}))
  hljs.registerLanguage(n, l as any);
hljs.registerAliases(["sh", "zsh", "shell", "console"], { languageName: "bash" });
hljs.registerAliases(["tsx", "ts"], { languageName: "typescript" });
hljs.registerAliases(["jsx"], { languageName: "javascript" });
hljs.registerAliases(["toml", "conf"], { languageName: "ini" });
hljs.registerAliases(["html", "svg"], { languageName: "xml" });
hljs.registerAliases(["metal", "cuda", "h"], { languageName: "cpp" });
hljs.registerAliases(["tex"], { languageName: "latex" });
hljs.registerAliases(["f90"], { languageName: "fortran" });
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export function highlight(code: string, lang?: string): string {
  const l = lang && hljs.getLanguage(lang) ? lang : "";
  if (!l || code.length > 60000) return esc(code);
  try {
    return hljs.highlight(code, { language: l, ignoreIllegals: true }).value;
  } catch {
    return esc(code);
  }
}
let math: string[] = [];
const put = (tex: string, display: boolean) => {
  let h: string;
  try {
    h = katex.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      output: "html",
      maxExpand: 500,
      maxSize: 40,
    });
  } catch {
    h = esc(tex);
  }
  math.push(h);
  return `<span data-math="${math.length - 1}"${display ? ' class="mb"' : ""}></span>`;
};
/** "$5 and $10" is money; "$v_0$" is math. */ const mathy = (t: string) =>
  /[\\^_=<>]|^[A-Za-z]$|^[A-Za-z]['′]?$|[A-Za-z]\s*[+\-*/]\s*[A-Za-z0-9]|^\d+(\.\d+)?\s*[+\-*/×]/.test(t);
const m = new Marked({ gfm: true, breaks: false });
m.use({
  extensions: [
    {
      name: "mathBlock",
      level: "block",
      start: (s: string) => s.match(/\$\$|\\\[/)?.index,
      tokenizer(s: string) {
        const x = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/.exec(s);
        if (x) return { type: "mathBlock", raw: x[0], tex: (x[1] ?? x[2]).trim() };
      },
      renderer: (t: any) => `<p>${put(t.tex, true)}</p>`,
    },
    {
      name: "mathInline",
      level: "inline",
      start: (s: string) => s.match(/\$|\\\(|\\\[/)?.index,
      tokenizer(s: string) {
        let x = /^\$\$([^$]+?)\$\$/.exec(s) || /^\\\[([\s\S]+?)\\\]/.exec(s);
        if (x) return { type: "mathInline", raw: x[0], tex: x[1].trim(), d: true };
        x = /^\\\(([\s\S]+?)\\\)/.exec(s);
        if (x) return { type: "mathInline", raw: x[0], tex: x[1] };
        x = /^\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?![\dA-Za-z])/.exec(s);
        if (x && mathy(x[1])) return { type: "mathInline", raw: x[0], tex: x[1] };
      },
      renderer: (t: any) => put(t.tex, !!t.d),
    },
  ] as any,
  renderer: {
    code({ text, lang }: any) {
      const l = (lang || "").split(/\s/)[0].toLowerCase();
      return `<div class="code"><div class="code-h"><span>${esc(l || "text")}</span><button data-copy type="button">Copy</button></div><pre><code>${highlight(text, l)}</code></pre></div>`;
    },
    link({ href, tokens }: any) {
      return `<a href="${esc(href)}" title="${esc(href)}">${(this as any).parser.parseInline(tokens)}</a>`;
    },
    image({ href, text }: any) {
      return `<a href="${esc(href)}">${esc(text || "image")}</a>`;
    },
    html({ text }: any) {
      return esc(text);
    },
    table(t: any) {
      const cell = (x: any, h: string) =>
        `<${h}${x.align ? ` align="${x.align}"` : ""} dir="auto">${(this as any).parser.parseInline(x.tokens)}</${h}>`;
      return `<div class="tw"><table><thead><tr>${t.header.map((x: any) => cell(x, "th")).join("")}</tr></thead><tbody>${t.rows.map((r: any) => `<tr>${r.map((x: any) => cell(x, "td")).join("")}</tr>`).join("")}</tbody></table></div>`;
    },
    paragraph({ tokens }: any) {
      return `<p dir="auto">${(this as any).parser.parseInline(tokens)}</p>\n`;
    },
  },
});
const cache = new Map<string, string>();
export function markdown(src: string, live = false): string {
  const hit = cache.get(src);
  if (hit) return hit;
  math = [];
  let h: string;
  try {
    h = DOMPurify.sanitize(m.parse(src) as string, {
      ADD_ATTR: ["data-math", "data-copy", "dir"],
      FORBID_TAGS: ["style", "form", "input", "img", "iframe"],
      ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|file:|\/|\.|#|~|[\w.-]+(?:\/|$))/i,
    });
  } catch {
    h = `<pre>${esc(src)}</pre>`;
  }
  const parts = math;
  h = h.replace(/<span data-math="(\d+)"([^>]*)><\/span>/g, (_, i, a) => `<span${a}>${parts[+i] ?? ""}</span>`); // KaTeX output is generated here, never taken from the text
  if (!live) {
    cache.set(src, h);
    if (cache.size > 400) cache.delete(cache.keys().next().value!);
  }
  return h;
}
