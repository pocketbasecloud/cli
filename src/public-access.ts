export type PublicAction = "list" | "view" | "create" | "update" | "delete";

export interface AccessField {
  name: string;
  type?: string;
  required?: boolean;
  primaryKey?: boolean;
  maxSelect?: number;
  collectionId?: string;
}

export interface AccessCollection {
  id?: string;
  name: string;
  type?: string;
  system?: boolean;
  viewQuery?: string;
  fields?: AccessField[];
  listRule?: string | null;
  viewRule?: string | null;
  createRule?: string | null;
  updateRule?: string | null;
  deleteRule?: string | null;
}

export interface PublicFinding {
  collection: string;
  actions: PublicAction[];
  message: string;
}

export interface PublicAccess {
  checked: boolean;
  findings: PublicFinding[];
}

const RULES = [
  { action: "list", key: "listRule", verb: "list" },
  { action: "view", key: "viewRule", verb: "read" },
  { action: "create", key: "createRule", verb: "create" },
  { action: "update", key: "updateRule", verb: "change" },
  { action: "delete", key: "deleteRule", verb: "delete" },
] as const;

const TOKEN =
  /\s+|\/\/[^\n]*|(?<text>"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*')|(?<name>[@#_A-Za-z][\w.:@#]*)|(?<number>-?\d+(?:\.\d+)?)|(?<sign>[?=!~<>]+)|(?<mark>&&|\|\||[(),])/y;
const EMPTY_LITERALS = ['""', "''", "null"];
const LITERAL_WORDS = ["null", "true", "false"];
const SIGNED_IN = "@request.auth.";
const SENT_BODY = /^@request\.(?:body|data)\./;
const SENT_BY_VISITOR = /^@request\.(?:body|data|query|headers)\./;
const LEFT_OUT_BY_VISITOR =
  /^@request\.(?:body|data|query|headers)\.\S+ is empty$/;
const JOINED = /^@collection\.([^.:]+)(?::[^.]+)?\.(.+)$/;
const NEVER_EMPTY_TYPES = ["number", "bool", "geoPoint", "autodate"];
const IS_EMPTY = " is empty";
const IS_NOT_EMPTY = " is not empty";
const MAX_WAYS_IN = 64;

type WayIn = string[];
type Operand = { kind: "text" | "name" | "number" | "function"; text: string };
type Token = { kind: string; text: string };

const CLOSED: WayIn[] = [];
const OPEN: WayIn[] = [[]];

function tokensOf(rule: string): Token[] {
  const tokens: Token[] = [];
  const scanner = new RegExp(TOKEN);
  while (scanner.lastIndex < rule.length) {
    const found = scanner.exec(rule);
    if (!found) throw new Error("The rule could not be read");
    const kind = Object.entries(found.groups ?? {})
      .find(([, text]) => text !== undefined);
    if (kind) tokens.push({ kind: kind[0], text: kind[1] });
  }
  return tokens;
}

class VisitorsView {
  private readonly tokens: Token[];
  private readonly action: PublicAction;
  private readonly collection: AccessCollection;
  private readonly all: AccessCollection[];
  private next = 0;

  constructor(
    rule: string,
    action: PublicAction,
    collection: AccessCollection,
    all: AccessCollection[],
  ) {
    this.tokens = tokensOf(rule);
    this.action = action;
    this.collection = collection;
    this.all = all;
  }

  waysIn(): WayIn[] {
    const ways = this.either();
    if (this.next < this.tokens.length) {
      throw new Error("The rule could not be read");
    }
    return ways
      .map((way) => [...new Set(way)].sort())
      .filter((way) =>
        !way.some((condition) =>
          condition.endsWith(IS_EMPTY) &&
          way.includes(condition.replace(IS_EMPTY, IS_NOT_EMPTY))
        )
      )
      .map((way) =>
        way.filter((condition) => !LEFT_OUT_BY_VISITOR.test(condition))
      );
  }

  private either(): WayIn[] {
    let ways = this.both();
    while (this.take("||")) ways = limited([...ways, ...this.both()]);
    return ways;
  }

  private both(): WayIn[] {
    let ways = this.one();
    while (this.take("&&")) {
      const others = this.one();
      ways = limited(
        ways.flatMap((way) => others.map((other) => [...way, ...other])),
      );
    }
    return ways;
  }

  private one(): WayIn[] {
    if (this.take("(")) {
      const ways = this.either();
      this.expect(")");
      return ways;
    }
    const left = this.operand();
    const sign = this.tokens[this.next++];
    if (sign?.kind !== "sign") throw new Error("The rule could not be read");
    return this.compare(left, sign.text, this.operand());
  }

  private operand(): Operand {
    const token = this.tokens[this.next++];
    if (token?.kind === "name" && this.take("(")) {
      const inner: string[] = [];
      while (!this.take(")")) {
        inner.push(this.take(",") ? ", " : this.operand().text);
      }
      return { kind: "function", text: `${token.text}(${inner.join("")})` };
    }
    if (
      token?.kind !== "text" && token?.kind !== "name" &&
      token?.kind !== "number"
    ) {
      throw new Error("The rule could not be read");
    }
    return { kind: token.kind, text: token.text };
  }

  private take(text: string): boolean {
    const token = this.tokens[this.next];
    if (token?.kind !== "mark" || token.text !== text) return false;
    this.next++;
    return true;
  }

  private expect(text: string): void {
    if (!this.take(text)) throw new Error("The rule could not be read");
  }

  private compare(left: Operand, sign: string, right: Operand): WayIn[] {
    const plain = sign.replace("?", "");
    const asks = (operand: Operand) =>
      operand.kind === "name" && operand.text.startsWith(SIGNED_IN);
    if (asks(left) || asks(right)) {
      const other = asks(left) ? right : left;
      if (plain === "=") return asks(other) ? OPEN : this.whenEmpty(other);
      if (plain === "!=") return asks(other) ? CLOSED : this.whenFilled(other);
      return CLOSED;
    }
    const comparesEmpty = isEmptyLiteral(left) !== isEmptyLiteral(right);
    if ((plain === "=" || plain === "!=") && comparesEmpty) {
      const other = isEmptyLiteral(left) ? right : left;
      return plain === "=" ? this.whenEmpty(other) : this.whenFilled(other);
    }
    return [[`${left.text} ${sign} ${right.text}`]];
  }

  private whenEmpty(operand: Operand): WayIn[] {
    if (isEmptyLiteral(operand)) return OPEN;
    return this.canBeEmpty(operand)
      ? [[`${this.shown(operand)}${IS_EMPTY}`]]
      : CLOSED;
  }

  private whenFilled(operand: Operand): WayIn[] {
    if (isEmptyLiteral(operand)) return CLOSED;
    return this.canBeEmpty(operand)
      ? [[`${this.shown(operand)}${IS_NOT_EMPTY}`]]
      : OPEN;
  }

  private shown(operand: Operand): string {
    const sent = operand.text.replace(SENT_BODY, "");
    return this.storesSent(sent) ? sent : operand.text;
  }

  private storesSent(path: string): boolean {
    const [name] = path.split(/[.:]/);
    return this.action === "create" &&
      (this.collection.fields ?? []).some((field) => field.name === name);
  }

  private canBeEmpty(operand: Operand): boolean {
    const text = operand.text;
    if (operand.kind !== "name" || LITERAL_WORDS.includes(text.toLowerCase())) {
      return false;
    }
    const joined = JOINED.exec(text);
    if (joined) {
      return this.pathCanBeEmpty(
        this.all.find((each) => each.name === joined[1]),
        joined[2],
      );
    }
    const sent = text.replace(SENT_BODY, "");
    if (sent !== text && this.storesSent(sent)) {
      return this.pathCanBeEmpty(this.collection, sent);
    }
    if (text.startsWith("@")) return SENT_BY_VISITOR.test(text);
    return this.pathCanBeEmpty(this.collection, text);
  }

  private pathCanBeEmpty(
    start: AccessCollection | undefined,
    path: string,
  ): boolean {
    const [names, modifier] = path.split(":");
    if (modifier === "each") return true;
    if (modifier && modifier !== "lower") return false;
    let collection = start;
    const steps = names.split(".");
    for (const [index, step] of steps.entries()) {
      const field = collection?.fields?.find((each) => each.name === step);
      if (!field) return true;
      const last = index === steps.length - 1;
      if (last && neverEqualsEmpty(field)) return false;
      if (!field.required && !field.primaryKey) return true;
      collection = this.all.find((each) => each.id === field.collectionId);
    }
    return false;
  }
}

function isEmptyLiteral(operand: Operand): boolean {
  return EMPTY_LITERALS.includes(operand.text.toLowerCase());
}

function neverEqualsEmpty(field: AccessField): boolean {
  return NEVER_EMPTY_TYPES.includes(field.type ?? "") ||
    (field.maxSelect ?? 1) > 1;
}

function limited(ways: WayIn[]): WayIn[] {
  if (ways.length > MAX_WAYS_IN) throw new Error("The rule is too long");
  return ways;
}

function waysIn(
  rule: string | null | undefined,
  action: PublicAction,
  collection: AccessCollection,
  all: AccessCollection[],
): WayIn[] {
  if (rule === null || rule === undefined) return CLOSED;
  if (rule.trim() === "") return OPEN;
  return new VisitorsView(rule, action, collection, all).waysIn();
}

function sameCollection(
  collection: AccessCollection,
  before: AccessCollection[],
  after: AccessCollection[],
): AccessCollection | undefined {
  const kept = (id: string | undefined) =>
    id !== undefined && after.some((each) => each.id === id);
  return before.find((each) =>
    each.id !== undefined && each.id === collection.id
  ) ??
    before.find((each) => each.name === collection.name && !kept(each.id));
}

function joined(words: string[]): string {
  return words.length < 2
    ? words.join("")
    : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

function describe(ways: WayIn[]): string {
  if (ways.some((way) => way.length === 0)) return "";
  return ` where ${ways.map((way) => way.join(" and ")).join(", or where ")}`;
}

function openedIn(
  collection: AccessCollection,
  before: AccessCollection[],
  after: AccessCollection[],
): PublicFinding[] {
  const earlier = sameCollection(collection, before, after);
  const queryChanged = earlier !== undefined &&
    (earlier.viewQuery ?? "") !== (collection.viewQuery ?? "");
  const opened = new Map<string, { actions: PublicAction[]; asks: boolean }>();
  for (const { action, key } of RULES) {
    const known = earlier && !queryChanged
      ? waysIn(earlier[key], action, earlier, before)
      : CLOSED;
    const fresh = waysIn(collection[key], action, collection, after)
      .filter((way) =>
        !known.some((each) =>
          each.every((condition) => way.includes(condition))
        )
      );
    if (fresh.length === 0) continue;
    const where = describe(fresh);
    const same = opened.get(where) ?? { actions: [], asks: false };
    opened.set(where, {
      actions: [...same.actions, action],
      asks: same.asks || Boolean(collection[key]?.includes(SIGNED_IN)),
    });
  }
  const noun = collection.type === "auth" ? "accounts" : "records";
  return [...opened].map(([where, { actions, asks }]) => {
    const verbs = RULES.filter(({ action }) => actions.includes(action))
      .map(({ verb }) => verb);
    return {
      collection: collection.name,
      actions,
      message:
        `Without signing in, anyone on the internet can ${
          joined(verbs)
        } ${noun} in "${collection.name}"${where}.` +
        (queryChanged ? " Its view query changed." : "") +
        (asks
          ? ' To require signing in, put @request.auth.id != "" && ( ) around the rule.'
          : ""),
    };
  });
}

export function newlyPublic(
  before: AccessCollection[],
  after: AccessCollection[],
): PublicFinding[] {
  return after
    .filter((collection) => collection.system !== true)
    .flatMap((collection) => openedIn(collection, before, after));
}
