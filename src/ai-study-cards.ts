import { App, TFile } from "obsidian";
import { callAiChat } from "./ai-client";
import { findUnprotectedTokenIndex } from "./media";
import {
  enqueueDiskWrite,
  getTodayISO,
  parseStudyDeckFileContent,
} from "./parser";
import { HINT_SEP, SrCard } from "./types";

export type AiCardDirectionMode = "auto" | "single" | "bi";

export interface GeneratedStudyCardDraft {
  id: string;
  question: string;
  answer: string;
  hint: string;
  isBi: boolean;
  sourceNote: string;
  selected: boolean;
}

export interface CollectedStudyNote {
  file: TFile;
  title: string;
  depth: number;
  text: string;
}

export interface ProjectNotesCollection {
  rootFile: TFile;
  notes: CollectedStudyNote[];
  totalNotesFound: number;
  totalChars: number;
  truncated: boolean;
}

export interface StudyProjectOption {
  path: string;
  title: string;
  isCompleted: boolean;
}

export type AiStudyCardsResult =
  | {
      ok: true;
      cards: GeneratedStudyCardDraft[];
      model: string;
      skippedDuplicates: number;
    }
  | { ok: false; error: string };

interface EffectiveStudyConfig {
  studyAreaName: string;
  autoInheritFromLinks: boolean;
  excludedFolders: string[];
  excludedTitlePrefixes: string[];
  excludedTags: string[];
}

const DEFAULT_EXCLUDED_FOLDERS = [
  "Templates",
  "Шаблоны",
  "Знания/Карточки",
  "Знания/Сборки",
  "Ежедневник",
  "Система",
  "Горизонты",
  "Грамматика",
  "Всякое",
];

const HARD_EXCLUDED_FOLDERS = [
  "ежедневник",
  "система",
  "горизонты",
  "грамматика",
  "всякое",
  "шаблоны",
  "templates",
  "знания/карточки",
  "знания/сборки",
];

const DEFAULT_EXCLUDED_PREFIXES = [
  "Учёба — ",
  "Шаблон",
  "Template",
  "Тренировка ",
];

const DEFAULT_EXCLUDED_TAGS = ["шаблон", "template"];

const HUB_NOTE_BASENAMES = new Set([
  "🏠главная",
  "🎓учёба",
  "💪здоровье",
  "📓дневник",
  "🌎английский и книги",
  "🧊3d",
  "знания",
  "ежедневник",
]);

const LEGACY_MATERIAL_TYPES_LOWER = new Set([
  "источник",
  "термин",
  "рисунок",
  "схема",
  "таблица",
  "конспект",
  "заметка",
  "расчёт",
  "алгоритм",
]);

const ROOT_DONE_STATUSES = new Set([
  "выполнено",
  "выполнен",
  "завершён",
  "завершена",
  "завершено",
  "сдана",
  "сдан",
  "готово",
  "архив",
  "отменён",
  "отменена",
  "done",
]);

const MAX_CONTEXT_CHARS = 36_000;
const MAX_EXISTING_CARDS_IN_PROMPT = 120;

function flatUnknown(val: unknown): unknown[] {
  if (val == null) return [];
  return Array.isArray(val) ? val.flatMap(flatUnknown) : [val];
}

function normalizeSpaces(s: unknown): string {
  return String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripOuterWikiBrackets(str: string): string {
  let s = String(str || "").trim();
  if (s.startsWith("!")) s = s.slice(1).trim();
  if (s.startsWith("[[")) s = s.slice(2);
  if (s.endsWith("]]")) s = s.slice(0, -2);
  return s;
}

function getEffectiveStudyConfig(app: App): EffectiveStudyConfig {
  const plugins = (
    app as unknown as {
      plugins?: {
        plugins?: Record<string, { settings?: Record<string, unknown> }>;
      };
    }
  ).plugins?.plugins;
  const s = plugins?.["my-study-compiler"]?.settings;

  const strOr = (v: unknown, def: string): string =>
    typeof v === "string" && v.trim() ? v.trim() : def;
  const arrOr = (v: unknown, def: string[]): string[] =>
    Array.isArray(v) && v.length > 0 ? v.map((x) => String(x)) : def;

  return {
    studyAreaName: strOr(s?.studyAreaName, "Учёба"),
    autoInheritFromLinks:
      typeof s?.autoInheritFromLinks === "boolean"
        ? s.autoInheritFromLinks
        : true,
    excludedFolders: arrOr(s?.excludedFolders, DEFAULT_EXCLUDED_FOLDERS),
    excludedTitlePrefixes: arrOr(
      s?.excludedTitlePrefixes,
      DEFAULT_EXCLUDED_PREFIXES
    ),
    excludedTags: arrOr(s?.excludedTags, DEFAULT_EXCLUDED_TAGS),
  };
}

function isExcludedStudyFile(
  app: App,
  file: TFile,
  cfg: EffectiveStudyConfig
): boolean {
  const baseLower = file.basename.toLowerCase();
  if (HUB_NOTE_BASENAMES.has(baseLower)) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(baseLower)) return true;
  if (/^тренировка\s+\d{4}-\d{2}-\d{2}$/i.test(baseLower)) return true;

  const cache = app.metadataCache.getFileCache(file);
  const fm = (cache?.frontmatter ?? {}) as Record<string, unknown>;

  if (
    Boolean(fm["колода_карточек"]) ||
    normalizeSpaces(fm["подтип"]).toLowerCase() === "карточки"
  ) {
    return true;
  }

  const areas = flatUnknown(fm["направление"])
    .map((x) => String(x).trim())
    .filter(Boolean);
  if (areas.length > 0 && !areas.includes(cfg.studyAreaName)) {
    return true;
  }

  const excludedFolders = [
    ...HARD_EXCLUDED_FOLDERS,
    ...cfg.excludedFolders
      .map((f) => f.trim().replace(/^\/+|\/+$/g, "").toLowerCase())
      .filter(Boolean),
  ];
  const pathLower = file.path.toLowerCase();
  const segments = pathLower.split("/").slice(0, -1);
  for (const ex of excludedFolders) {
    if (pathLower.startsWith(ex + "/") || segments.includes(ex)) return true;
  }

  const prefixes = cfg.excludedTitlePrefixes
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (prefixes.some((pr) => baseLower.startsWith(pr))) return true;

  const excludedTags = cfg.excludedTags
    .map((t) => t.trim().replace(/^#/, "").toLowerCase())
    .filter(Boolean);
  const fmTags = flatUnknown(fm["tags"]).map((t) =>
    String(t).replace(/^#/, "").toLowerCase()
  );
  const inlineTags = (cache?.tags ?? []).map((t) =>
    t.tag.replace(/^#/, "").toLowerCase()
  );
  if ([...fmTags, ...inlineTags].some((t) => excludedTags.includes(t))) {
    return true;
  }

  const typeLower = normalizeSpaces(fm["тип"]).toLowerCase();
  if (
    typeLower === "шаблон" ||
    typeLower === "template" ||
    typeLower === "тренировка" ||
    typeLower === "книга"
  ) {
    return true;
  }

  const tplFlag = fm["шаблон"];
  if (tplFlag === true || String(tplFlag ?? "").toLowerCase() === "true") {
    return true;
  }

  return false;
}

function resolveLinkToMarkdownFile(
  app: App,
  rawLink: unknown,
  sourcePath: string
): TFile | null {
  if (!rawLink) return null;
  if (
    typeof rawLink === "object" &&
    typeof (rawLink as { path?: unknown }).path === "string"
  ) {
    const f = app.vault.getAbstractFileByPath(
      (rawLink as { path: string }).path
    );
    return f instanceof TFile && f.extension === "md" ? f : null;
  }
  const clean = stripOuterWikiBrackets(String(rawLink))
    .split("|")[0]
    ?.split("#")[0]
    ?.trim();
  if (!clean) return null;

  const direct = app.vault.getAbstractFileByPath(clean);
  if (direct instanceof TFile && direct.extension === "md") return direct;

  const withMd = app.vault.getAbstractFileByPath(
    clean.endsWith(".md") ? clean : clean + ".md"
  );
  if (withMd instanceof TFile && withMd.extension === "md") return withMd;

  const dest = app.metadataCache.getFirstLinkpathDest(clean, sourcePath);
  return dest instanceof TFile && dest.extension === "md" ? dest : null;
}

function getExplicitParentPaths(app: App, file: TFile): string[] {
  const fm = app.metadataCache.getFileCache(file)?.frontmatter as
    | Record<string, unknown>
    | undefined;
  if (!fm) return [];
  const out: string[] = [];
  for (const raw of flatUnknown(fm["родитель"])) {
    const resolved = resolveLinkToMarkdownFile(app, raw, file.path);
    if (resolved && resolved.path !== file.path && !out.includes(resolved.path)) {
      out.push(resolved.path);
    }
  }
  return out;
}

function isRootProjectCandidate(app: App, file: TFile): boolean {
  const fm = app.metadataCache.getFileCache(file)?.frontmatter as
    | Record<string, unknown>
    | undefined;
  if (!fm) return false;
  const status = normalizeSpaces(fm["статус"]);
  const deadline = normalizeSpaces(fm["дедлайн"] ?? fm["срок"]);
  const typeLower = normalizeSpaces(fm["тип"]).toLowerCase();
  return Boolean(status || deadline) && !LEGACY_MATERIAL_TYPES_LOWER.has(typeLower);
}

/**
 * Находит привязанный проект по полю `родитель` в frontmatter колоды карточек.
 */
export function resolveDeckParentProject(
  app: App,
  deckFile: TFile
): TFile | null {
  const parents = getExplicitParentPaths(app, deckFile);
  for (const p of parents) {
    const f = app.vault.getAbstractFileByPath(p);
    if (f instanceof TFile && f.extension === "md") return f;
  }
  return null;
}

/**
 * Возвращает список всех учебных проектов (активные первыми, затем завершённые).
 */
export function listStudyProjects(app: App): StudyProjectOption[] {
  const cfg = getEffectiveStudyConfig(app);
  const files = app.vault.getMarkdownFiles();
  const options: StudyProjectOption[] = [];

  for (const file of files) {
    if (isExcludedStudyFile(app, file, cfg)) continue;
    const fm = app.metadataCache.getFileCache(file)?.frontmatter as
      | Record<string, unknown>
      | undefined;
    if (!fm) continue;

    const areas = flatUnknown(fm["направление"]).map((x) => String(x).trim());
    if (!areas.includes(cfg.studyAreaName)) continue;

    const parents = getExplicitParentPaths(app, file);
    if (parents.length > 0) continue;

    const status = normalizeSpaces(fm["статус"]);
    const deadline = normalizeSpaces(fm["дедлайн"] ?? fm["срок"]);
    const typeLower = normalizeSpaces(fm["тип"]).toLowerCase();
    const isLeafMaterial =
      !status && !deadline && LEGACY_MATERIAL_TYPES_LOWER.has(typeLower);
    if (isLeafMaterial) continue;

    const isCompleted = ROOT_DONE_STATUSES.has(status.toLowerCase());
    options.push({
      path: file.path,
      title: file.basename,
      isCompleted,
    });
  }

  options.sort((a, b) => {
    if (a.isCompleted !== b.isCompleted) return a.isCompleted ? 1 : -1;
    return a.title.localeCompare(b.title, "ru", { numeric: true });
  });
  return options;
}

/**
 * Очищает Markdown заметки, оставляя только текст и LaTeX-формулы.
 */
export function cleanNoteMarkdownForAi(raw: string): string {
  let s = String(raw ?? "");
  // Убираем YAML frontmatter
  s = s.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  // Убираем HTML и SR-комментарии
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  // Убираем служебные кодблоки (dataview, дашборды)
  s = s.replace(/```(?:dataviewjs?|my-[\w-]+)[\s\S]*?```/gi, "");
  // Убираем встроенные медиа/картинки
  s = s.replace(/!\[\[[^\]]*\]\]/g, "");
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  // Разворачиваем вики-ссылки в читаемый текст
  s = s.replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?\|([^\]]+)\]\]/g, "$2");
  s = s.replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?\]\]/g, "$1");
  // Разворачиваем markdown-ссылки в текст
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Убираем пустые маркеры и лишние переносы
  s = s.replace(/[ \t]+\n/g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

/**
 * Рекурсивно собирает главную заметку проекта и все дочерние заметки (на любую глубину).
 * Читает только текст и формулы (без схем/аннотаций и изображений).
 */
export async function collectProjectNotes(
  app: App,
  rootFile: TFile
): Promise<ProjectNotesCollection> {
  const cfg = getEffectiveStudyConfig(app);
  const allMd = app.vault.getMarkdownFiles();
  const eligibleByPath = new Map<string, TFile>();
  const explicitParentsByPath = new Map<string, string[]>();
  const explicitChildren = new Map<string, TFile[]>();

  for (const file of allMd) {
    if (file.path !== rootFile.path && isExcludedStudyFile(app, file, cfg)) {
      continue;
    }
    eligibleByPath.set(file.path, file);
    const parents = getExplicitParentPaths(app, file);
    explicitParentsByPath.set(file.path, parents);
    for (const pPath of parents) {
      const list = explicitChildren.get(pPath) ?? [];
      list.push(file);
      explicitChildren.set(pPath, list);
    }
  }

  const visited = new Set<string>([rootFile.path]);
  const queue: Array<{ file: TFile; depth: number }> = [
    { file: rootFile, depth: 0 },
  ];
  const rawCollected: CollectedStudyNote[] = [];

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { file, depth } = item;

    let rawContent = "";
    try {
      rawContent = await app.vault.cachedRead(file);
    } catch {
      rawContent = "";
    }

    const cleaned = cleanNoteMarkdownForAi(rawContent);
    if (cleaned.length > 0) {
      rawCollected.push({
        file,
        title: file.basename,
        depth,
        text: cleaned,
      });
    }

    // 1. Явные дочерние заметки по полю `родитель`
    const children = explicitChildren.get(file.path) ?? [];
    children.sort((a, b) =>
      a.basename.localeCompare(b.basename, "ru", { numeric: true })
    );
    for (const child of children) {
      if (visited.has(child.path)) continue;
      visited.add(child.path);
      queue.push({ file: child, depth: depth + 1 });
    }

    // 2. Автонаследование по исходящим вики-ссылкам из текста заметки (без схем)
    if (cfg.autoInheritFromLinks) {
      const cache = app.metadataCache.getFileCache(file);
      for (const linkRef of cache?.links ?? []) {
        const cleanLink = String(linkRef.link || "")
          .split("#")[0]
          ?.split("|")[0]
          ?.trim();
        if (!cleanLink) continue;
        const dest = app.metadataCache.getFirstLinkpathDest(
          cleanLink,
          file.path
        );
        if (!dest || dest.extension !== "md") continue;
        if (visited.has(dest.path)) continue;
        if (!eligibleByPath.has(dest.path)) continue;

        const targetExplicitParents =
          explicitParentsByPath.get(dest.path) ?? [];
        if (targetExplicitParents.length > 0) continue;
        if (isRootProjectCandidate(app, dest)) continue;

        visited.add(dest.path);
        queue.push({ file: dest, depth: depth + 1 });
      }
    }
  }

  // Ограничиваем суммарный объём текста, чтобы уверенно помещаться в контекст модели
  let totalChars = 0;
  let truncated = false;
  const boundedNotes: CollectedStudyNote[] = [];

  for (const note of rawCollected) {
    if (totalChars >= MAX_CONTEXT_CHARS) {
      truncated = true;
      break;
    }
    const remaining = MAX_CONTEXT_CHARS - totalChars;
    if (note.text.length <= remaining) {
      boundedNotes.push(note);
      totalChars += note.text.length;
    } else if (remaining >= 400) {
      boundedNotes.push({
        ...note,
        text: note.text.slice(0, remaining).trimEnd() + "\n…",
      });
      totalChars = MAX_CONTEXT_CHARS;
      truncated = true;
      break;
    } else {
      truncated = true;
      break;
    }
  }

  return {
    rootFile,
    notes: boundedNotes,
    totalNotesFound: rawCollected.length,
    totalChars,
    truncated,
  };
}

export async function readExistingDeckCards(
  app: App,
  deckFile: TFile
): Promise<SrCard[]> {
  try {
    const content = await app.vault.read(deckFile);
    const fm = app.metadataCache.getFileCache(deckFile)?.frontmatter as
      | Record<string, unknown>
      | undefined;
    const title = String(fm?.["название_темы"] || deckFile.basename).trim();
    const parsed = parseStudyDeckFileContent(
      content,
      deckFile.path,
      title,
      getTodayISO()
    );
    return parsed.cards;
  } catch {
    return [];
  }
}

const LATEX_CONTROL_PREFIX_RE =
  /^(?:frac|forall|flat|tau|text|theta|times|tan|to|tilde|triangle|top|beta|bar|begin|binom|boldsymbol|big|bot|bullet|rho|right|mathrm|mathbf|mathbb|mathcal|rightarrow|rangle|nu|neq|nabla|not|norm|natural|neg|ni|nless|ngtr)(?![a-zA-Z])/;

/**
 * Чинит одиночные обратные слеши LaTeX внутри JSON-строк (например \sigma, \frac, \tau),
 * чтобы JSON.parse не падал и не превращал \frac/\tau в управляющие символы.
 */
function repairLatexEscapesInJson(jsonStr: string): string {
  let out = "";
  let inString = false;

  for (let i = 0; i < jsonStr.length; i++) {
    const ch = jsonStr[i]!;
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }

    if (ch !== "\\") {
      out += ch;
      continue;
    }

    const next = jsonStr[i + 1];
    if (next === undefined) {
      out += "\\\\";
      continue;
    }

    if (next === '"' || next === "\\" || next === "/") {
      out += "\\" + next;
      i++;
      continue;
    }

    if (next === "u") {
      const hex = jsonStr.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += "\\u" + hex;
        i += 5;
        continue;
      }
      out += "\\\\u";
      i++;
      continue;
    }

    if (
      next === "b" ||
      next === "f" ||
      next === "n" ||
      next === "r" ||
      next === "t"
    ) {
      const lookahead = jsonStr.slice(i + 1, i + 18);
      if (LATEX_CONTROL_PREFIX_RE.test(lookahead)) {
        out += "\\\\" + next;
      } else {
        out += "\\" + next;
      }
      i++;
      continue;
    }

    // Все остальные \sigma, \alpha, \Delta, \cdot, \{ и т.д. — удваиваем слеш
    out += "\\\\" + next;
    i++;
  }

  return out;
}

function parseJsonObjectWithLatexFallback(
  rawContent: string
): Record<string, unknown> | null {
  const cleaned = rawContent
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  const candidate = jsonMatch[0];
  const repaired = repairLatexEscapesInJson(candidate);

  for (const str of [repaired, candidate]) {
    try {
      const parsed = JSON.parse(str) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // пробуем следующий вариант
    }
  }
  return null;
}

function replaceUnprotectedSequence(
  input: string,
  seq: string,
  replacement: string
): string {
  let current = input;
  for (let guard = 0; guard < 20; guard++) {
    const found = findUnprotectedTokenIndex(current, (s, idx) =>
      s.startsWith(seq, idx) ? seq.length : 0
    );
    if (!found) break;
    current =
      current.slice(0, found.index) +
      replacement +
      current.slice(found.index + found.length);
  }
  return current;
}

export function sanitizeStudyCardField(raw: unknown): string {
  let s = String(raw ?? "")
    .replace(/\r?\n|\r/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  s = replaceUnprotectedSequence(s, ":::", ":");
  s = replaceUnprotectedSequence(s, "::", ":");
  s = replaceUnprotectedSequence(s, HINT_SEP, " / ");
  return s.trim();
}

function normalizeForDedup(s: string): string {
  return s
    .toLowerCase()
    .replace(/[«»"'`.,!?;:()\[\]{}—–\-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatStudyCardLine(card: {
  question: string;
  answer: string;
  hint: string;
  isBi: boolean;
}): string {
  const q = sanitizeStudyCardField(card.question);
  const a = sanitizeStudyCardField(card.answer);
  const h = sanitizeStudyCardField(card.hint);
  if (!q || !a) {
    throw new Error("Вопрос и ответ не могут быть пустыми.");
  }
  const front = h ? `${q}${HINT_SEP}${h}` : q;
  const sep = card.isBi ? ":::" : "::";
  return `${front} ${sep} ${a}`;
}

export async function appendStudyCardsToDeck(
  app: App,
  deckFile: TFile,
  cards: Array<{ question: string; answer: string; hint: string; isBi: boolean }>
): Promise<number> {
  const lines = cards.map((c) => formatStudyCardLine(c));
  if (lines.length === 0) return 0;

  await enqueueDiskWrite(async () => {
    const curContent = await app.vault.read(deckFile);
    const prefix =
      curContent.length > 0 && !curContent.endsWith("\n") ? "\n" : "";
    await app.vault.append(deckFile, prefix + lines.join("\n") + "\n");
  });

  return lines.length;
}

export async function requestAiStudyCards(
  app: App,
  params: {
    deckTitle: string;
    projectName: string;
    collection: ProjectNotesCollection;
    existingCards: SrCard[];
    directionMode: AiCardDirectionMode;
    focusPrompt?: string;
    isFollowUp?: boolean;
  }
): Promise<AiStudyCardsResult> {
  if (params.collection.notes.length === 0) {
    return {
      ok: false,
      error: "В заметках этого проекта не найдено текста для генерации.",
    };
  }

  const hasExisting = params.existingCards.length > 0;

  const directionRule =
    params.directionMode === "single"
      ? 'Для всех карточек ставь "isBi": false (односторонние: Вопрос → Ответ).'
      : params.directionMode === "bi"
        ? 'Для всех карточек ставь "isBi": true (двусторонние: Термин/Формула ⇄ Определение/Смысл — формулируй обе стороны так, чтобы карточка работала в обе стороны).'
        : 'Поле "isBi": ставь true только для пар «Термин ⇄ Определение» или «Величина/обозначение ⇄ Формула/смысл», где оба направления однозначны; для вопросов «почему / как / какие параметры / этапы» ставь false.';

  const systemPrompt = [
    "Ты методист по интервальному повторению (Spaced Repetition). Твоя задача — создать качественные, понятные и лаконичные учебные карточки на русском языке СТРОГО на основе переданных заметок проекта.",
    "Правила качества карточек:",
    "1. Атомарность: одна карточка = один конкретный факт, понятие, зависимость, параметр, этап методики или формула. Избегай расплывчатых вопросов вроде «Расскажи про...».",
    "2. Чёткие и самодостаточные формулировки: вопрос должен быть понятен без контекста конкретной заметки (указывай предмет/материал/метод в вопросе, если нужно). Ответ — точный и компактный (1–2 коротких предложения или формула с расшифровкой).",
    "3. Формулы: если в заметках есть важные формулы, переноси их в валидном LaTeX ($...$ внутри текста или $$...$$ для отдельной формулы). Внутри JSON обязательно удваивай обратный слеш в LaTeX (например \\\\frac{a}{b}, \\\\sigma, \\\\rho).",
    "4. Не выдумывай факты, числа, термины или формулы, которых нет в исходных заметках. Сохраняй терминологию автора заметок.",
    `5. ${directionRule}`,
    '6. Поле "hint" — короткое пояснение или контекст на обороте (до 90 символов) только если оно реально помогает запомнить; если не нужно — оставляй пустую строку "".',
    "7. Запрещены переносы строк внутри question, answer и hint; не используй символы :: и // внутри текста.",
    "8. Если передан список уже существующих карточек колоды — НЕ дублируй их ни дословно, ни по смыслу. Покрывай ещё не охваченные аспекты заметок.",
    "9. Объём определяется плотностью заметок, без фиксированной квоты: отбирай только действительно ценные для запоминания факты, закономерности, термины, параметры и формулы. Лучше вернуть 3–5 сильных карточек, чем раздувать список банальностями. Верхний предел за один проход — 20 карточек (если материала больше, бери самое важное в первую очередь; остальное доберём следующим запросом).",
    params.isFollowUp
      ? '10. Это дополнительный проход («Ещё»): ищи оставшиеся важные нюансы, детали методики, ограничения или формулы, которых ещё нет в списке существующих карточек. Если весь значимый материал уже покрыт — честно верни {"cards":[]}, не придумывай лишнее.'
      : '10. Если весь значимый материал заметок уже полностью покрыт существующими карточками колоды — верни {"cards":[]}.',
    "Верни СТРОГО один валидный JSON-объект без markdown-обёртки и пояснений:",
    '{"cards":[{"question":"...","answer":"...","hint":"","isBi":false,"source":"Название заметки"}]}',
  ].join("\n");

  const existingNormalized = new Set<string>();
  const existingLines: string[] = [];
  for (const c of params.existingCards) {
    const normQ = normalizeForDedup(c.question);
    if (normQ) existingNormalized.add(normQ);
    if (existingLines.length < MAX_EXISTING_CARDS_IN_PROMPT) {
      const qShort = c.question.slice(0, 110);
      const aShort = c.answer.slice(0, 90);
      existingLines.push(`- ${qShort} :: ${aShort}`);
    }
  }

  const notesSections = params.collection.notes.map((n, idx) => {
    const role = n.depth === 0 ? "главная заметка проекта" : `дочерняя заметка (уровень ${n.depth})`;
    return `=== Заметка ${idx + 1}: ${n.title} (${role}) ===\n${n.text}`;
  });

  const userParts: string[] = [
    `Проект: ${params.projectName}`,
    `Колода: ${params.deckTitle}`,
    params.isFollowUp
      ? "Режим: добор оставшегося ценного материала (без повтора уже созданных карточек)."
      : "Режим: сбалансированный набор ключевых карточек по всему материалу проекта.",
  ];

  if (params.focusPrompt && params.focusPrompt.trim()) {
    userParts.push(`Дополнительный фокус от пользователя: ${params.focusPrompt.trim()}`);
  }

  if (existingLines.length > 0) {
    userParts.push(
      "",
      `Уже существующие карточки в этой колоде (${params.existingCards.length} шт. — НЕ дублируй их):`,
      ...existingLines
    );
  }

  userParts.push("", "Заметки проекта:", ...notesSections);

  let skippedDuplicates = 0;

  const res = await callAiChat<GeneratedStudyCardDraft[]>(app, {
    systemPrompt,
    userPrompt: userParts.join("\n"),
    temperature: 0.25,
    maxTokens: 8192,
    title: "Obsidian SR Trainer",
    validate: (rawContent) => {
      const parsed = parseJsonObjectWithLatexFallback(rawContent);
      if (!parsed) {
        return { ok: false, error: "Ответ модели не удалось разобрать как JSON" };
      }

      if (!Array.isArray(parsed.cards)) {
        return { ok: false, error: "В ответе отсутствует массив cards" };
      }
      const rawCards = parsed.cards;
      if (rawCards.length === 0) {
        if (hasExisting) {
          skippedDuplicates = 0;
          return { ok: true, value: [] };
        }
        return { ok: false, error: "Модель вернула пустой список карточек" };
      }

      const seenBatch = new Set<string>();
      const out: GeneratedStudyCardDraft[] = [];
      let localSkipped = 0;

      for (const rawItem of rawCards) {
        if (!rawItem || typeof rawItem !== "object") continue;
        const obj = rawItem as Record<string, unknown>;
        const question = sanitizeStudyCardField(obj.question ?? obj.q ?? obj.front);
        const answer = sanitizeStudyCardField(obj.answer ?? obj.a ?? obj.back);
        const hint = sanitizeStudyCardField(obj.hint ?? obj.note ?? "");
        const sourceNote = normalizeSpaces(obj.source ?? obj.sourceNote ?? "").slice(0, 80);

        if (!question || !answer) continue;

        const normQ = normalizeForDedup(question);
        if (!normQ) continue;
        if (existingNormalized.has(normQ) || seenBatch.has(normQ)) {
          localSkipped++;
          continue;
        }
        seenBatch.add(normQ);

        const isBi =
          params.directionMode === "bi"
            ? true
            : params.directionMode === "single"
              ? false
              : Boolean(obj.isBi ?? obj.bidirectional);

        out.push({
          id: `ai-${Date.now()}-${out.length}-${Math.random().toString(16).slice(2, 6)}`,
          question,
          answer,
          hint,
          isBi,
          sourceNote,
          selected: true,
        });
      }

      skippedDuplicates = localSkipped;

      if (out.length === 0) {
        if (hasExisting && localSkipped > 0) {
          return { ok: true, value: [] };
        }
        return {
          ok: false,
          error: "В ответе не нашлось валидных карточек",
        };
      }

      return { ok: true, value: out };
    },
  });

  if (!res.ok) return res;
  return {
    ok: true,
    cards: res.value,
    model: res.model,
    skippedDuplicates,
  };
}