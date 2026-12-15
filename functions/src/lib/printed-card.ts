/**
 * Comparing the details read from a printed ID card (on-device OCR in the scanner app) with the QR
 * owner's vendor record. The server is authoritative: the app only reads the card and sends text.
 *
 * The vendor-ID normalization (`normalizeOcrVendorId`) is mirrored in the scanner app's
 * `citypass/src/utils/card-ocr.ts` (kept as a copy: no cross-folder imports). Change both together.
 * The app's split of name / association / business type may be wrong: `compareCard` checks that the
 * words read belong to the record, whatever slot they were read into (`poolCheck`). Otherwise the
 * per-field comparison (`textStatuses`) decides; it can re-split the words at the field boundaries,
 * so the app has to keep them in card order.
 */
import { parseIsoDate } from "./dates.js";

/** Fields compared between the printed card and the QR owner's record, in display order. */
export const CARD_FIELDS = ["vendorId", "fullName", "associationName", "businessType", "expiryDate"] as const;
export type CardField = (typeof CARD_FIELDS)[number];

export type FieldCheckStatus = "match" | "mismatch" | "unread";
export type FieldCheck = { field: CardField; status: FieldCheckStatus };

/** What the scanner read from the printed card. Only `vendorId` is required. */
export type PrintedCard = {
  vendorId: string;
  fullName?: string;
  associationName?: string;
  businessType?: string;
  /** `YYYY-MM-DD`. */
  expiryDate?: string;
};

/** The record fields a printed card is compared with (a subset of `VendorDoc`). */
export type CardRecord = {
  id: string;
  fullName: string;
  associationName?: string;
  businessType?: string;
  expiryDate: string;
};

/** Max length of each printed text field. */
export const PRINTED_TEXT_MAX = 200;

/** Similarity (0..1) at or above which two normalized texts count as the same (OCR tolerance). */
export const TEXT_MATCH_THRESHOLD = 0.85;

/** OCR confusions fixed inside the digit groups of a Vendor ID only (after upper-casing). */
export const OCR_DIGIT_SWAPS: Readonly<Record<string, string>> = { O: "0", I: "1", L: "1", "|": "1", S: "5", B: "8" };

const DIGIT_GROUP = /^[0-9OIL|SB]{4}$/;

/**
 * Normalizes a Vendor ID read from a card or typed: trim, upper case, remove spaces around dashes,
 * and in the year/sequence groups only, swap O→0, I/l/|→1, S→5, B→8. The result still has to pass
 * `isVendorId`; this does not validate.
 */
export function normalizeOcrVendorId(raw: string): string {
  const compact = raw.trim().toUpperCase().replace(/\s*-\s*/g, "-");
  const parts = compact.split("-");
  if (parts.length !== 4 || parts[0] !== "CEB" || parts[1] !== "VND") return compact;
  const fix = (group: string) =>
    DIGIT_GROUP.test(group) ? group.replace(/[OIL|SB]/g, (c) => OCR_DIGIT_SWAPS[c] ?? c) : group;
  return `CEB-VND-${fix(parts[2])}-${fix(parts[3])}`;
}

/**
 * Accents folded (Ñ→N, É→E: the card font and OCR may drop them), upper case, every run of
 * non-alphanumerics → one space, trimmed.
 */
export function normalizeCardText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

/** Levenshtein edit distance (insert, delete, substitute; each costs 1). */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = row;
  }
  return prev[b.length];
}

/** 1 − distance / longer length (1 = identical). Both empty → 1. */
export function similarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  return longest === 0 ? 1 : 1 - levenshtein(a, b) / longest;
}

const sortedTokens = (value: string) => value.split(" ").filter(Boolean).sort().join(" ");

/**
 * True when two texts are the same after normalizing, or similar enough (≥ 0.85). Names are also
 * compared with their words sorted ("VENDOR, TEST A" = "TEST A VENDOR"); the better score counts.
 */
export function textMatches(printed: string, recorded: string): boolean {
  const a = normalizeCardText(printed);
  const b = normalizeCardText(recorded);
  if (!a || !b) return a === b;
  if (a === b) return true;
  const score = Math.max(similarity(a, b), similarity(sortedTokens(a), sortedTokens(b)));
  return score >= TEXT_MATCH_THRESHOLD;
}

/** The text fields printed one after another on the card, in card order. */
const CONSECUTIVE_TEXT_FIELDS = ["fullName", "associationName", "businessType"] as const;
type TextField = (typeof CONSECUTIVE_TEXT_FIELDS)[number];

/** Above this many printed words in the text fields, the boundary re-split is skipped (bounded work). */
export const MAX_RESPLIT_WORDS = 40;
/** Above this many normalized characters in the text fields, the boundary re-split is skipped. */
export const MAX_RESPLIT_CHARS = 300;

const words = (value: string) => normalizeCardText(value).split(" ").filter(Boolean);

/** One printed word is the recorded word: equal, or similar enough (same OCR tolerance). */
const wordMatches = (printed: string, recorded: string) =>
  printed === recorded || similarity(printed, recorded) >= TEXT_MATCH_THRESHOLD;

/** Removes from `pool` one word that matches `word` (an equal one first). False when none does. */
function takeWord(pool: string[], word: string): boolean {
  let index = pool.indexOf(word);
  if (index < 0) index = pool.findIndex((candidate) => wordMatches(word, candidate));
  if (index < 0) return false;
  pool.splice(index, 1);
  return true;
}

/**
 * True when the words moved into a field are its record's own words: each one matches a distinct
 * record word that the field's kept words do not already account for. So a moved word is never an
 * extra (junk, another vendor's or a duplicated) word left for the whole-field tolerance to absorb.
 */
function movedWordsBelong(kept: readonly string[], moved: readonly string[], recorded: string): boolean {
  if (moved.length === 0) return true;
  const pool = words(recorded);
  for (const word of kept) takeWord(pool, word);
  return moved.every((word) => takeWord(pool, word));
}

/**
 * The phone's OCR has no layout information, so it cannot always tell where the name ends and the
 * association begins (a name wrapped onto two lines, an association tail read with the business
 * type). When a read text field does not match, the printed words of the read text fields, kept in
 * card order, are re-split at other boundaries. A split counts only if every read field keeps at
 * least one word and every word moved across a boundary belongs to the record field it moves into
 * (`movedWordsBelong`); then each part is compared with its record field (`textMatches`). The split
 * with the most matching fields is used if it beats the original split. Unread fields stay unread
 * and take no words. A re-split therefore only relocates the record's own words: a different,
 * extra or missing word still mismatches as in the per-field check.
 */
export function textStatuses(printed: PrintedCard, record: CardRecord): Record<TextField, FieldCheckStatus> {
  const recorded = (field: TextField) => record[field] ?? "";
  const statuses = {} as Record<TextField, FieldCheckStatus>;
  for (const field of CONSECUTIVE_TEXT_FIELDS) {
    const value = printed[field];
    statuses[field] = value === undefined ? "unread" : textMatches(value, recorded(field)) ? "match" : "mismatch";
  }
  const read = CONSECUTIVE_TEXT_FIELDS.filter((field) => printed[field] !== undefined);
  const matchCount = (s: Record<TextField, FieldCheckStatus>) => read.filter((f) => s[f] === "match").length;
  if (read.length < 2 || matchCount(statuses) === read.length) return statuses;

  // The printed words in card order, and where each read field's own words start and end.
  const all: string[] = [];
  const own = read.map((field) => {
    const start = all.length;
    all.push(...words(printed[field] ?? ""));
    return { start, end: all.length };
  });
  if (all.length > MAX_RESPLIT_WORDS || all.join(" ").length > MAX_RESPLIT_CHARS) return statuses;

  let best = statuses;
  let bestCount = matchCount(statuses);
  // Every split of `all` into `read.length` contiguous, non-empty parts: `cuts[i]` is where part i starts.
  const evaluate = (cuts: number[]) => {
    const next = { ...statuses };
    const parts = read.map((field, i) => {
      const start = cuts[i];
      const end = i + 1 < read.length ? cuts[i + 1] : all.length;
      const from = Math.max(start, own[i].start);
      const to = Math.min(end, own[i].end);
      const kept = from < to ? all.slice(from, to) : [];
      const moved = from < to ? [...all.slice(start, from), ...all.slice(to, end)] : all.slice(start, end);
      return { field, text: all.slice(start, end).join(" "), kept, moved };
    });
    if (!parts.every((p) => movedWordsBelong(p.kept, p.moved, recorded(p.field)))) return;
    for (const p of parts) next[p.field] = textMatches(p.text, recorded(p.field)) ? "match" : "mismatch";
    const count = matchCount(next);
    if (count > bestCount) {
      best = next;
      bestCount = count;
    }
  };
  const search = (cuts: number[]) => {
    if (bestCount === read.length) return;
    if (cuts.length === read.length) {
      evaluate(cuts);
      return;
    }
    const remaining = read.length - cuts.length;
    for (let cut = cuts[cuts.length - 1] + 1; cut <= all.length - remaining; cut++) search([...cuts, cut]);
  };
  search([0]);
  return best;
}

/**
 * The photo-box placeholder printed for a vendor without a photo: the first character of the first
 * word plus the first character of the last word, upper case (the portal's `initialsOf`), then
 * normalized like card text. Empty for a one-word name: no strip then (a one-letter word is not a
 * placeholder the app could send).
 */
export function recordInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return "";
  return normalizeCardText(`${parts[0][0] ?? ""}${parts[parts.length - 1][0] ?? ""}`).replace(/ /g, "");
}

/**
 * Removes the record's photo-box initials (e.g. "JJ" for "JOEL JELMANI") from the read text fields.
 * Mirrors the scanner app's photo-box rule (`citypass/src/utils/card-ocr.ts`, `dropPhotoInitials`)
 * for APKs already in the field, which may send `fullName: "JJ"` and shift the other fields. Only
 * a standalone printed word equal to the initials is removed, and nothing is removed when the
 * initials are themselves a word of the record's name, association or business type. A field emptied this way stays read (empty text), so `textStatuses`
 * moves the record's own words back into it. The initials come from the QR owner's own record, so
 * a card printed with another vendor's name still mismatches.
 */
function stripRecordInitials(printed: PrintedCard, record: CardRecord): PrintedCard {
  const initials = recordInitials(record.fullName);
  if (initials.length < 2) return printed;
  const next: PrintedCard = { ...printed };
  // `textStatuses` moves words across the three fields, so a word of any of them is real text
  // (e.g. the suffix "II" of "ISIDRO SANTOS II" read at the association's start): keep it everywhere.
  if (CONSECUTIVE_TEXT_FIELDS.some((field) => words(record[field] ?? "").includes(initials))) return printed;
  let changed = false;
  for (const field of CONSECUTIVE_TEXT_FIELDS) {
    const value = printed[field];
    if (value === undefined) continue;
    const printedWords = words(value);
    const kept = printedWords.filter((word) => word !== initials);
    if (kept.length === printedWords.length) continue;
    next[field] = kept.join(" ");
    changed = true;
  }
  return changed ? next : printed;
}

/** Words at least this long may differ by `POOL_TYPO_MAX_DISTANCE` edits ("CRUS" for "CRUZ"). */
export const POOL_TYPO_MIN_LENGTH = 4;
export const POOL_TYPO_MAX_DISTANCE = 1;

/** One word read is the recorded word: equal, similar enough, or one typo in a word of 4+ characters. */
function poolWordMatches(a: string, b: string): boolean {
  if (wordMatches(a, b)) return true;
  return Math.min(a.length, b.length) >= POOL_TYPO_MIN_LENGTH && levenshtein(a, b) <= POOL_TYPO_MAX_DISTANCE;
}

/** A word of one text field (of the card or the record), and whether it is already paired. */
type PoolWord = { field: TextField; text: string; used: boolean };

const poolWords = (fields: readonly TextField[], source: Partial<Record<TextField, string>>): PoolWord[] =>
  fields.flatMap((field) => words(source[field] ?? "").map((text) => ({ field, text, used: false })));

/** The `count` consecutive words from `start`, or null unless all are unused words of one field. */
function unusedRun(list: readonly PoolWord[], start: number, count: number): PoolWord[] | null {
  const run = list.slice(start, start + count);
  return run.length === count && run.every((w) => !w.used && w.field === run[0].field) ? run : null;
}

const joined = (run: readonly PoolWord[]) => run.map((w) => w.text).join("");

/** How many consecutive words read are paired with how many consecutive record words. */
type RunShape = readonly [read: number, recorded: number];
const SINGLE: readonly RunShape[] = [[1, 1]];
const PAIRS: readonly RunShape[] = [[1, 2], [2, 1]];
const TRIPLES: readonly RunShape[] = [[1, 3], [3, 1]];

const exactRuns = (read: readonly PoolWord[], recorded: readonly PoolWord[]) => joined(read) === joined(recorded);

/**
 * `poolWordMatches` on the joined texts. When words are joined, the edits must also be fewer than the
 * shortest joined part's letters, so the tolerance never hides a whole missing or extra word
 * ("GALLARDO" is not "F" + "GALLARDO").
 */
function fuzzyRuns(read: readonly PoolWord[], recorded: readonly PoolWord[]): boolean {
  const a = joined(read);
  const b = joined(recorded);
  if (!poolWordMatches(a, b)) return false;
  const parts = read.length > 1 ? read : recorded;
  return parts.length === 1 || levenshtein(a, b) < Math.min(...parts.map((w) => w.text.length));
}

/** Pairs unused words read, in card order, with the first unused record words that `matches` accepts. */
function pairWords(
  scanned: readonly PoolWord[],
  pool: readonly PoolWord[],
  shapes: readonly RunShape[],
  matches: typeof exactRuns,
): void {
  const pairAt = (start: number) => {
    for (const [readCount, recordedCount] of shapes) {
      const read = unusedRun(scanned, start, readCount);
      if (!read) continue;
      for (let i = 0; i < pool.length; i++) {
        const recorded = unusedRun(pool, i, recordedCount);
        if (!recorded || !matches(read, recorded)) continue;
        for (const word of [...read, ...recorded]) word.used = true;
        return;
      }
    }
  };
  for (let start = 0; start < scanned.length; start++) pairAt(start);
}

/**
 * True when the words read in the text fields are the record's own words, whatever slot OCR put them
 * in. Every word read must be paired with a record word, and every record word of a read field must
 * be paired; words of unread fields may be read elsewhere or not at all. Each word is used once, so a
 * missing, extra, duplicated or different word fails. Two or three consecutive words of one field may
 * be read as one word, or the reverse (see `fuzzyRuns`). Exact pairs are taken before fuzzy ones. The
 * pairing is greedy: it can rarely miss a valid pairing, but true always means one was found. False
 * when no text was read or the read is over the re-split limits (bounded work).
 */
function poolCheck(card: PrintedCard, record: CardRecord): boolean {
  const read = CONSECUTIVE_TEXT_FIELDS.filter((field) => card[field] !== undefined);
  const scanned = poolWords(read, card);
  if (read.length === 0 || scanned.length > MAX_RESPLIT_WORDS) return false;
  if (scanned.map((w) => w.text).join(" ").length > MAX_RESPLIT_CHARS) return false;

  const required = poolWords(read, record);
  const optional = poolWords(CONSECUTIVE_TEXT_FIELDS.filter((field) => card[field] === undefined), record);
  const pool = [...required, ...optional];
  for (const matches of [exactRuns, fuzzyRuns]) {
    for (const shapes of [SINGLE, PAIRS, TRIPLES]) pairWords(scanned, pool, shapes, matches);
  }
  return [...scanned, ...required].every((w) => w.used);
}

/**
 * The text fields' statuses: every read field matches when all words read are the record's own
 * (`poolCheck`); otherwise the per-field result (`textStatuses`) stands. So the word check only ever
 * turns a mismatch into a match, never the reverse.
 */
function poolStatuses(card: PrintedCard, record: CardRecord): Record<TextField, FieldCheckStatus> {
  if (!poolCheck(card, record)) return textStatuses(card, record);
  const status = (field: TextField) => (card[field] === undefined ? "unread" : "match");
  return {
    fullName: status("fullName"),
    associationName: status("associationName"),
    businessType: status("businessType"),
  };
}

/** One or two lower-case letters on their own at the start of a text: "br" in "br BONJOVI P. IWAYON". */
const LEADING_FRAGMENT = /^\s*[a-z]{1,2}\s+(?=\S)/;

/**
 * Removes a stray lower-case fragment from the start of each read text field. The card prints names
 * in upper case, so OCR read it from something else (the photo-box initials, the background picture).
 * Only the start: a lower-case "jr" or "ii" after a name is a real suffix. Upper-case words are kept:
 * "MA. TERESA SANTOS" is not "TERESA SANTOS".
 */
function stripLeadingFragments(printed: PrintedCard): PrintedCard {
  const next: PrintedCard = { ...printed };
  for (const field of CONSECUTIVE_TEXT_FIELDS) {
    const value = printed[field];
    if (value !== undefined) next[field] = value.replace(LEADING_FRAGMENT, "");
  }
  return next;
}

/**
 * `poolStatuses`, compared again without stray leading fragments when a field mismatches. The second
 * result is used only if more fields match, so a card that matched as read still matches.
 */
function readStatuses(card: PrintedCard, record: CardRecord): Record<TextField, FieldCheckStatus> {
  const asRead = poolStatuses(card, record);
  const matches = (s: Record<TextField, FieldCheckStatus>) => CONSECUTIVE_TEXT_FIELDS.filter((f) => s[f] === "match").length;
  // Nothing to fix, or nothing to remove: skip the second comparison.
  if (!CONSECUTIVE_TEXT_FIELDS.some((f) => asRead[f] === "mismatch")) return asRead;
  if (!CONSECUTIVE_TEXT_FIELDS.some((f) => LEADING_FRAGMENT.test(card[f] ?? ""))) return asRead;
  const cleaned = poolStatuses(stripLeadingFragments(card), record);
  return matches(cleaned) > matches(asRead) ? cleaned : asRead;
}

/**
 * What the portal prints for a vendor with no business type (`ID_CARD_BUSINESS_PLACEHOLDER`,
 * upper-cased by `cardBusinessType` in citypass-portal/src/utils/id-card-html.ts). Keep the two in step.
 */
export const BUSINESS_TYPE_PLACEHOLDER = "TYPE OF BUSINESS";

/**
 * The record as it is printed: an empty business type is printed as `BUSINESS_TYPE_PLACEHOLDER`,
 * so a card printed before the business type was filled in (e.g. right after an import) still scans
 * (card-field-partial-match, empty business type).
 */
function withPrintedPlaceholders(record: CardRecord): CardRecord {
  return record.businessType?.trim() ? record : { ...record, businessType: BUSINESS_TYPE_PLACEHOLDER };
}

/**
 * Per-field comparison of a printed card with the QR owner's record, in `CARD_FIELDS` order.
 * Fields not sent are `unread`. `printed.vendorId` must already be normalized. Name, association
 * and business type match when the words read are the record's own, in any slot, or when they match
 * field by field (see `poolStatuses`), after the record's photo-box initials are removed
 * (`stripRecordInitials`) and stray leading fragments are ignored (`readStatuses`). When the vendor ID
 * matches, a mismatching association or business type still matches at 50% of its words
 * (`fieldMostlyMatches`), and the name at 50% (`nameMostlyMatches`). The vendor ID must be equal; the expiry date must be equal, or (vendor ID matching) differ only by a later last digit of the day (`expiryMostlyMatches`).
 */
export function compareCard(printed: PrintedCard, record: CardRecord): FieldCheck[] {
  record = withPrintedPlaceholders(record);
  const card = stripRecordInitials(printed, record);
  const text = { ...readStatuses(card, record) };
  const vendorId: FieldCheckStatus = printed.vendorId === record.id ? "match" : "mismatch";
  const expiryDate: FieldCheckStatus =
    printed.expiryDate === undefined
      ? "unread"
      : printed.expiryDate === record.expiryDate ||
          (vendorId === "match" && expiryMostlyMatches(printed.expiryDate, record.expiryDate))
        ? "match"
        : "mismatch";
  // Association and business type pass at 50% of their words when the vendor ID matches
  // (card-field-partial-match): an OCR miss on one word no longer flags the card.
  const partly = (field: "associationName" | "businessType"): FieldCheckStatus => {
    const value = printed[field];
    return text[field] === "mismatch" && vendorId === "match" && value !== undefined && fieldMostlyMatches(value, record[field] ?? "")
      ? "match"
      : text[field];
  };
  // A read that stopped after the name's wrapped tail (nameTailAsAssociation): the tail sent as the
  // association completes the name, and the association itself was never read.
  const tailOfName = nameTailAsAssociation(card, record, vendorId, text.associationName);
  if (tailOfName) text.fullName = "match";
  const associationName = tailOfName ? "unread" : partly("associationName");
  const businessType = associationTailAsBusinessType(printed, record, vendorId, associationName) ? "unread" : partly("businessType");
  const othersAgree =
    vendorId === "match" &&
    expiryDate !== "mismatch" &&
    associationName !== "mismatch" &&
    businessType !== "mismatch";
  const fullName =
    text.fullName === "mismatch" && othersAgree && printed.fullName !== undefined && nameMostlyMatches(printed.fullName, record.fullName)
      ? "match"
      : text.fullName;
  return [
    { field: "vendorId", status: vendorId },
    { field: "fullName", status: fullName },
    { field: "associationName", status: associationName },
    { field: "businessType", status: businessType },
    { field: "expiryDate", status: expiryDate },
  ];
}

/**
 * True when the phone's read stopped after the name's wrapped second line, which it then sent as the
 * association (card-name-tail-truncated-read). Example: "JAKOSALEM, ISIDRA" + "BALDIVING" for
 * "JAKOSALEM, ISIDRA BALDIVING", association "PVO", with nothing read below. OCR has no font size,
 * and the boundary re-split cannot empty a read field, so the name and association mismatched.
 * Only when the vendor ID matches, the association does not match as read, no business type was read
 * (the read stopped there), the association's words are the record name's own missing words
 * (`movedWordsBelong`), and name + association match the record's name. The association is then
 * "unread", not a match: it was never read.
 */
function nameTailAsAssociation(
  printed: PrintedCard,
  record: CardRecord,
  vendorId: FieldCheckStatus,
  associationName: FieldCheckStatus,
): boolean {
  if (vendorId !== "match" || associationName !== "mismatch") return false;
  if (printed.fullName === undefined || printed.associationName === undefined || printed.businessType !== undefined) return false;
  const name = words(printed.fullName);
  const tail = words(printed.associationName);
  if (name.length === 0 || tail.length === 0) return false;
  if (!movedWordsBelong(name, tail, record.fullName)) return false;
  return textMatches([...name, ...tail].join(" "), record.fullName);
}

/**
 * True when the business type read is only the last word(s) of the recorded association, e.g.
 * "ASSOCIATION" for "SAMPLE UNITED VENDORS and PHOTOGRAPHERS ASSOCIATION" with business type
 * "KEYCHAIN". Verifier APKs up to the verifier-business-type-before-mayor fix dropped the business
 * type line when OCR did not read the issuer right above "… Mayor", so the association's wrapped
 * tail was sent as the business type. The business type was then not read at all: it is "unread"
 * (not checked), not a mismatch. Only with the vendor ID matching and the association a match.
 */
function associationTailAsBusinessType(
  printed: PrintedCard,
  record: CardRecord,
  vendorId: FieldCheckStatus,
  associationName: FieldCheckStatus,
): boolean {
  if (vendorId !== "match" || associationName !== "match" || printed.businessType === undefined) return false;
  const read = words(printed.businessType);
  const association = words(record.associationName ?? "");
  if (read.length === 0 || read.length >= association.length) return false;
  if (words(record.businessType ?? "").join(" ") === read.join(" ")) return false;
  return association.slice(-read.length).join(" ") === read.join(" ");
}

/**
 * Share (0..1) of the registered name's words that must be found in the name read from the card.
 * OCR sometimes misses a word (a wrapped last word) or adds a stray one from the background
 * ("bila SAMPLEDAO, TESTMAD" for "SAMPLEDAO, TESTMAD KORANA": 2 of 3 words = 67%).
 */
export const NAME_PARTIAL_MATCH_RATIO = 0.5;
/** Fewest registered name words that must be found, so a one-word overlap never passes on its own. */
export const NAME_PARTIAL_MIN_WORDS = 2;
/**
 * Shortest word that counts toward the share. Initials ("F."), particles ("DE", "LA") and suffixes
 * ("JR", "SR") are too weak to vouch for a name, so "BONJOVI P. SANTOS" is not 2 of 3 of
 * "BONJOVI P. IWAYON".
 */
export const NAME_PARTIAL_MIN_WORD_LENGTH = 3;

/**
 * True when at least `NAME_PARTIAL_MATCH_RATIO` of the registered name's words of
 * `NAME_PARTIAL_MIN_WORD_LENGTH`+ letters (and at least `NAME_PARTIAL_MIN_WORDS` of them) appear
 * among the words read, each read word used once and compared with the same OCR tolerance as the word
 * check. Extra words read are ignored. Only used when the vendor ID matches and no other field
 * mismatches (`compareCard`), so a card printed with a different person's name (0 of 3) still
 * mismatches.
 */
export function nameMostlyMatches(printedName: string, recordedName: string): boolean {
  const recorded = words(recordedName).filter((word) => word.length >= NAME_PARTIAL_MIN_WORD_LENGTH);
  if (recorded.length === 0) return false;
  const pool = words(printedName);
  let found = 0;
  for (const word of recorded) {
    const index = pool.findIndex((candidate) => poolWordMatches(candidate, word));
    if (index < 0) continue;
    pool.splice(index, 1);
    found++;
  }
  return found >= NAME_PARTIAL_MIN_WORDS && found / recorded.length >= NAME_PARTIAL_MATCH_RATIO;
}

/**
 * Share (0..1) of the registered association's or business type's words that must be found in the
 * text read from the card (card-field-partial-match): "PLAZA SUGBO" for "PLAZA SUGBO VENDORS
 * ASSOCIATION" is 2 of 4 = 50%.
 */
export const FIELD_PARTIAL_MATCH_RATIO = 0.5;

/**
 * True when at least `FIELD_PARTIAL_MATCH_RATIO` of the registered association's or business type's
 * words of `NAME_PARTIAL_MIN_WORD_LENGTH`+ letters (and at least one) appear among the words read,
 * each read word used once, with the same OCR word tolerance as the name check. Extra words read are
 * ignored. Only used when the vendor ID matches (`compareCard`).
 */
export function fieldMostlyMatches(printedText: string, recordedText: string): boolean {
  const recorded = words(recordedText).filter((word) => word.length >= NAME_PARTIAL_MIN_WORD_LENGTH);
  if (recorded.length === 0) return false;
  const pool = words(printedText);
  let found = 0;
  // Pass 1 pairs words as before; pass 2 tries stray-digit removal only on what is left, so the
  // new tolerance can only add pairs, never take a word an earlier rule would have paired.
  const unmatched: string[] = [];
  for (const word of recorded) {
    const index = pool.findIndex((candidate) => poolWordMatches(candidate, word));
    if (index < 0) {
      unmatched.push(word);
      continue;
    }
    pool.splice(index, 1);
    found++;
  }
  for (const word of unmatched) {
    const index = pool.findIndex((candidate) => poolWordMatches(withoutStrayDigits(candidate, word), word));
    if (index < 0) continue;
    pool.splice(index, 1);
    found++;
  }
  return found >= 1 && found / recorded.length >= FIELD_PARTIAL_MATCH_RATIO;
}

/** At most this many digits OCR stuck to the start or end of a word ("PVO4"): card-field-stray-digits. */
export const MAX_STRAY_DIGITS = 2;
const STRAY_DIGITS = new RegExp(`^[0-9]{0,${MAX_STRAY_DIGITS}}([A-Z].*[A-Z]|[A-Z])[0-9]{0,${MAX_STRAY_DIGITS}}$`);

/**
 * `read` without the 1–2 stray digits (in total) OCR attached at its start and/or end ("PVO4" → "PVO"), when the
 * registered word has no digits (a real "ZONE4" is compared as read). Otherwise `read` unchanged.
 */
function withoutStrayDigits(read: string, recorded: string): string {
  if (/[0-9]/.test(recorded)) return read;
  const match = STRAY_DIGITS.exec(read);
  return match && read.length - match[1].length <= MAX_STRAY_DIGITS ? match[1] : read;
}

/**
 * True when the printed expiry differs from the record only by an OCR slip in the day's last digit
 * (card-expiry-day-tolerance): same year, same month, same tens digit of the day, and the printed day
 * at or after the recorded one ("2027-12-19" for "2027-12-13"). Only used when the vendor ID matches.
 * The pass status is always computed from the recorded expiry, so this never makes a pass valid.
 */
export function expiryMostlyMatches(printedDate: string, recordedDate: string): boolean {
  const printed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(printedDate);
  const recorded = /^(\d{4})-(\d{2})-(\d{2})$/.exec(recordedDate);
  if (!printed || !recorded || !isIsoDate(printedDate) || !isIsoDate(recordedDate)) return false;
  if (printed[1] !== recorded[1] || printed[2] !== recorded[2]) return false;
  const day = Number(printed[3]);
  const recordedDay = Number(recorded[3]);
  return Math.floor(day / 10) === Math.floor(recordedDay / 10) && day >= recordedDay;
}

/** True when any read field differs from the record. */
export function hasMismatch(checks: readonly FieldCheck[]): boolean {
  return checks.some((c) => c.status === "mismatch");
}

/** A strict, real `YYYY-MM-DD` date. */
export function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && parseIsoDate(value) !== null;
}
