import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** PEP 503 normalisation: case-insensitive, runs of - _ . are equivalent. */
export function normalizeDistName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, "-");
}

/** Import name -> distribution names that provide it, where they differ from the import name. */
const IMPORT_TO_DIST: Record<string, string[]> = {
  yaml: ["pyyaml", "ruamel.yaml"],
  PIL: ["pillow", "pillow-simd"],
  cv2: ["opencv-python", "opencv-python-headless", "opencv-contrib-python", "opencv-contrib-python-headless"],
  sklearn: ["scikit-learn"],
  skimage: ["scikit-image"],
  bs4: ["beautifulsoup4"],
  dateutil: ["python-dateutil"],
  OpenSSL: ["pyopenssl"],
  jwt: ["pyjwt"],
  jose: ["python-jose"],
  Crypto: ["pycryptodome", "pycrypto", "pycryptodomex"],
  Cryptodome: ["pycryptodomex"],
  attr: ["attrs"],
  attrs: ["attrs"],
  MySQLdb: ["mysqlclient"],
  psycopg2: ["psycopg2-binary", "psycopg2"],
  serial: ["pyserial"],
  docx: ["python-docx"],
  pptx: ["python-pptx"],
  magic: ["python-magic", "python-magic-bin"],
  dotenv: ["python-dotenv"],
  git: ["gitpython"],
  zmq: ["pyzmq"],
  usb: ["pyusb"],
  win32api: ["pywin32"],
  win32con: ["pywin32"],
  win32com: ["pywin32"],
  win32gui: ["pywin32"],
  pythoncom: ["pywin32"],
  pywintypes: ["pywin32"],
  slugify: ["python-slugify"],
  ldap: ["python-ldap"],
  nacl: ["pynacl"],
  socks: ["pysocks"],
  Levenshtein: ["python-levenshtein", "levenshtein"],
  mpl_toolkits: ["matplotlib"],
  pkg_resources: ["setuptools"],
  _pytest: ["pytest"],
  fitz: ["pymupdf"],
  telegram: ["python-telegram-bot"],
  rest_framework: ["djangorestframework"],
  corsheaders: ["django-cors-headers"],
  markdown: ["markdown"],
  ruamel: ["ruamel.yaml"],
  tensorflow: ["tensorflow-cpu", "tensorflow-gpu", "tensorflow-macos", "tensorflow-intel"],
  gi: ["pygobject"],
  Xlib: ["python-xlib"],
  wx: ["wxpython"],
  zstd: ["zstandard"],
  lz4: ["lz4"],
  jenkins: ["python-jenkins"],
  consul: ["python-consul"],
  memcache: ["python-memcached"],
  dns: ["dnspython"],
  engineio: ["python-engineio"],
  socketio: ["python-socketio"],
  multipart: ["python-multipart"],
  flask_sqlalchemy: ["flask-sqlalchemy"],
  sqlalchemy: ["sqlalchemy"],
  google: ["protobuf", "googleapis-common-protos"],
  grpc: ["grpcio"],
  grpc_status: ["grpcio-status"],
  httplib2: ["httplib2"],
  xdist: ["pytest-xdist"],
  setuptools_scm: ["setuptools-scm"],
  pyarrow: ["pyarrow"],
  jinja2: ["jinja2"],
  markupsafe: ["markupsafe"],
  tomli_w: ["tomli-w"],
  msgpack: ["msgpack", "msgpack-python"],
  lxml: ["lxml"],
  Bio: ["biopython"],
  snappy: ["python-snappy"],
  Image: ["pillow"],
  mx: ["egenix-mx-base"],
  OpenGL: ["pyopengl"],
  pygame: ["pygame"],
  netaddr: ["netaddr"],
  ibm_db: ["ibm-db"],
  azure: [],
};

/** Namespace-style import roots shared by many distributions named `<root>-...`. */
const NAMESPACE_PREFIXES: Record<string, string[]> = {
  google: ["google-"],
  azure: ["azure-"],
  sphinxcontrib: ["sphinxcontrib-"],
  zope: ["zope-"],
  jaraco: ["jaraco-"],
  backports: ["backports-"],
  ruamel: ["ruamel-"],
  opentelemetry: ["opentelemetry-"],
  aws_cdk: ["aws-cdk-"],
  flask_restx: ["flask-restx"],
  mypy_boto3: ["mypy-boto3-"],
  types: ["types-"],
};

/** Is import root `top` provided by one of the (normalised) declared distribution names? */
export function isDeclaredDistribution(top: string, declared: ReadonlySet<string>): boolean {
  if (declared.has(normalizeDistName(top))) return true;
  for (const d of IMPORT_TO_DIST[top] ?? []) if (declared.has(normalizeDistName(d))) return true;
  const lower = IMPORT_TO_DIST[top.toLowerCase()];
  if (lower) for (const d of lower) if (declared.has(normalizeDistName(d))) return true;
  for (const prefix of NAMESPACE_PREFIXES[top] ?? []) {
    for (const name of declared) if (name.startsWith(normalizeDistName(prefix))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------------------------

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

/** `requests[security]>=2 ; python_version<'3'` -> `requests`; undefined for local paths / URLs without a name. */
export function requirementName(spec: string): string | undefined {
  let s = spec.trim();
  if (!s) return undefined;
  s = s.replace(/\s+#.*$/, "");
  const semi = s.indexOf(";");
  if (semi !== -1) s = s.slice(0, semi).trim();
  // `name @ url`: a file:/path url is local source in this repo, not a third-party package
  const at = s.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*@\s*(.*)$/);
  if (at) return /^(file:|\.|\/|~)/.test(at[2].trim()) ? undefined : at[1];
  const egg = s.match(/[#&]egg=([A-Za-z0-9][A-Za-z0-9._-]*)/);
  if (egg) return egg[1];
  if (/^(https?|git\+|hg\+|svn\+|bzr\+|file):|^[./~\\]/.test(s)) return undefined;
  const m = s.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
  return m ? m[1] : undefined;
}

function readText(path: string): string | undefined {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function insideRoot(path: string, rootAbs: string): boolean {
  return path === rootAbs || path.startsWith(rootAbs.endsWith(sep) ? rootAbs : rootAbs + sep);
}

export function parseRequirementsTxt(
  text: string,
  dirAbs: string,
  rootAbs: string,
  out: Set<string>,
  depth = 0,
  visited: Set<string> = new Set()
): void {
  const joined = text.replace(/\\\r?\n/g, " ");
  for (const raw of joined.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const inc = line.match(/^(?:-r|--requirement|-c|--constraint)[\s=]*(\S+)/);
    if (inc) {
      if (depth >= 4) continue;
      const target = resolve(dirAbs, inc[1]);
      if (visited.has(target) || !insideRoot(target, rootAbs)) continue;
      visited.add(target);
      const t = readText(target);
      if (t !== undefined) parseRequirementsTxt(t, dirname(target), rootAbs, out, depth + 1, visited);
      continue;
    }
    const edit = line.match(/^(?:-e|--editable)[\s=]*(.*)$/);
    if (edit) {
      const n = requirementName(edit[1]);
      if (n && /egg=/.test(edit[1])) out.add(normalizeDistName(n));
      continue;
    }
    if (line.startsWith("-")) continue;
    const n = requirementName(line);
    if (n) out.add(normalizeDistName(n));
  }
}

interface TomlEntry {
  table: string;
  key: string;
  value: string;
}

function stripTomlComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

function bracketBalance(text: string): number {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
  }
  return depth;
}

function tomlStrings(value: string): string[] {
  // drop inline tables first: `{include-group = "x"}` and `{ version = "1" }` hold no requirement strings
  let v = value;
  for (let i = 0; i < 4; i++) v = v.replace(/\{[^{}]*\}/g, "");
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(v))) out.push(m[1] ?? m[2]);
  return out;
}

/** A tolerant scanner for the parts of TOML that list dependencies. Never throws. */
export function scanToml(text: string): TomlEntry[] {
  const entries: TomlEntry[] = [];
  let table = "";
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i]).trim();
    if (!line) continue;
    const header = line.match(/^\[\[?\s*(.+?)\s*\]\]?$/);
    if (header && !line.includes("=")) {
      table = header[1].replace(/["']/g, "").replace(/\s*\.\s*/g, ".");
      continue;
    }
    const kv = line.match(/^("[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].replace(/^["']|["']$/g, "");
    let value = kv[2];
    if (/^("""|''')/.test(value)) {
      const delim = value.slice(0, 3);
      if (value.indexOf(delim, 3) === -1) {
        while (++i < lines.length && !lines[i].includes(delim)) continue;
      }
      entries.push({ table, key, value: "" });
      continue;
    }
    let guard = 0;
    while (bracketBalance(value) > 0 && i + 1 < lines.length && guard++ < 2000) {
      value += "\n" + stripTomlComment(lines[++i]);
    }
    entries.push({ table, key, value });
  }
  return entries;
}

const ARRAY_KEYS = new Set(["dependencies", "dev-dependencies", "requires", "extra-dependencies", "install_requires", "install-requires"]);

export function parsePyproject(text: string, out: Set<string>): void {
  for (const { table, key, value } of scanToml(text)) {
    const t = table;
    const isDictStyle =
      /^tool\.poetry(\.|$)/.test(t) && /(^|\.)(dev-)?dependencies(\.[^.]+)?$/.test(t) && !/^tool\.poetry\.extras/.test(t);
    if (isDictStyle) {
      const sub = t.match(/(?:^|\.)(?:dev-)?dependencies\.([^.]+)$/);
      if (sub) {
        if (key === "version") out.add(normalizeDistName(sub[1]));
        continue;
      }
      if (key === "python" || /\bpath\s*=/.test(value)) continue; // interpreter pin / local path dependency
      out.add(normalizeDistName(key));
      continue;
    }
    const arrayish =
      value.trimStart().startsWith("[") &&
      (ARRAY_KEYS.has(key) || /(^|\.)(optional-dependencies|dependency-groups|dev-dependencies)$/.test(t));
    if (arrayish) {
      for (const s of tomlStrings(value)) {
        const n = requirementName(s);
        if (n) out.add(normalizeDistName(n));
      }
    }
  }
}

export function parsePipfile(text: string, out: Set<string>): void {
  for (const { table, key, value } of scanToml(text)) {
    if (table !== "packages" && table !== "dev-packages") continue;
    if (/\b(path|file)\s*=/.test(value)) continue;
    out.add(normalizeDistName(key));
  }
}

export function parseSetupCfg(text: string, out: Set<string>): void {
  let section = "";
  let key = "";
  let buf: string[] = [];
  const flush = () => {
    const wanted =
      (section === "options" && ["install_requires", "setup_requires", "tests_require", "extras_require"].includes(key)) ||
      section === "options.extras_require";
    if (wanted) {
      for (const l of buf) {
        const n = requirementName(l);
        if (n) out.add(normalizeDistName(n));
      }
    }
    key = "";
    buf = [];
  };
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*[#;]/.test(raw)) continue;
    const sec = raw.match(/^\[([^\]]+)\]\s*$/);
    if (sec) {
      flush();
      section = sec[1].trim();
      continue;
    }
    if (/^\s+\S/.test(raw) && key) {
      buf.push(raw.trim());
      continue;
    }
    const kv = raw.match(/^([A-Za-z0-9_.-]+)\s*[=:]\s*(.*)$/);
    if (kv) {
      flush();
      key = kv[1];
      if (kv[2].trim()) buf.push(kv[2].trim());
    }
  }
  flush();
}

/** Heuristic scan of the requirement keywords of a setup.py (never executed). */
export function parseSetupPy(text: string, out: Set<string>): void {
  const re = /\b(install_requires|setup_requires|tests_require|extras_require)\s*=\s*([[{])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    const start = i;
    for (; i < text.length && i - start < 20000; i++) {
      const c = text[i];
      if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    const body = text.slice(start, i + 1);
    const isDict = m[2] === "{";
    const re2 = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g;
    let s: RegExpExecArray | null;
    while ((s = re2.exec(body))) {
      const str = s[1] ?? s[2];
      // in an extras_require dict the keys are extra names, not distributions
      if (isDict && /^\s*:/.test(body.slice(s.index + s[0].length))) continue;
      const n = requirementName(str);
      if (n) out.add(normalizeDistName(n));
    }
  }
}

// ---------------------------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------------------------

export interface DeclaredDeps {
  /** At least one manifest was found between the file and the root. */
  found: boolean;
  names: Set<string>;
}

const dirCache = new Map<string, { found: boolean; names: Set<string> }>();

export function clearDepsCache(): void {
  dirCache.clear();
}

function ownManifest(dirAbs: string, rootAbs: string): { found: boolean; names: Set<string> } {
  const names = new Set<string>();
  let found = false;
  let entries: string[] = [];
  try {
    entries = readdirSync(dirAbs).slice(0, 5000);
  } catch {
    return { found, names };
  }
  const has = new Set(entries);
  const reqFiles = entries.filter((e) => /^requirements.*\.(txt|in)$/i.test(e));
  if (has.has("requirements")) {
    try {
      for (const e of readdirSync(join(dirAbs, "requirements")).slice(0, 200)) {
        if (/\.(txt|in)$/i.test(e)) reqFiles.push(join("requirements", e));
      }
    } catch {
      // not a directory
    }
  }
  for (const f of reqFiles.slice(0, 50)) {
    const p = join(dirAbs, f);
    const t = readText(p);
    if (t === undefined) continue;
    found = true;
    parseRequirementsTxt(t, dirname(p), rootAbs, names);
  }
  const simple: Array<[string, (t: string, o: Set<string>) => void]> = [
    ["pyproject.toml", parsePyproject],
    ["setup.cfg", parseSetupCfg],
    ["setup.py", parseSetupPy],
    ["Pipfile", parsePipfile],
  ];
  for (const [file, parse] of simple) {
    if (!has.has(file)) continue;
    const t = readText(join(dirAbs, file));
    if (t === undefined) continue;
    found = true;
    try {
      parse(t, names);
    } catch {
      // a manifest we cannot parse declares nothing
    }
  }
  return { found, names };
}

/** Declared distributions from every manifest between `fromDirAbs` and `rootAbs` (inclusive), nearest first. Cached. */
export function declaredDependencies(fromDirAbs: string, rootAbs: string): DeclaredDeps {
  const dirs: string[] = [];
  let cur = fromDirAbs;
  if (!insideRoot(cur, rootAbs)) cur = rootAbs;
  for (let i = 0; i < 64; i++) {
    dirs.push(cur);
    if (cur === rootAbs) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const names = new Set<string>();
  let found = false;
  for (const d of dirs) {
    let own = dirCache.get(d);
    if (!own) {
      own = ownManifest(d, rootAbs);
      if (dirCache.size > 5000) dirCache.clear();
      dirCache.set(d, own);
    }
    if (own.found) found = true;
    for (const n of own.names) names.add(n);
  }
  return { found, names };
}
