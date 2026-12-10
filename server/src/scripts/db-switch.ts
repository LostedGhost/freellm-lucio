/**
 * Move the PostgreSQL persistence (DATABASE_URL) to another server.
 *
 *   npm run db:switch                      # asks for the URLs (hidden input)
 *   npm run db:switch -- --db freellm --write-env
 *
 * Steps:
 *   1. connect to the new server with the URL you give;
 *   2. create the target database (default `freellm`) if it does not exist;
 *   3. create the snapshot table (same DDL as the running server);
 *   4. optionally copy the snapshots from the old DATABASE_URL (never
 *      overwrites a newer snapshot already on the new server);
 *   5. print the DATABASE_URL to put on the host (masked unless --show-url),
 *      and with --write-env store it in the repository's .env.
 *
 * URLs are read from a hidden prompt so the password stays out of the shell
 * history. Non-interactive use: NEW_DATABASE_URL / OLD_DATABASE_URL env vars.
 * Nothing is ever deleted, on either server.
 */
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';
import pg from 'pg';
import { pgConnectionConfig, SNAPSHOT_TABLE, SNAPSHOT_TABLE_DDL } from '../db/neon-persistence.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = process.env.FREEAPI_ENV_PATH ?? path.resolve(__dirname, '../../../.env');
const DB_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

interface Options {
  db: string;
  writeEnv: boolean;
  showUrl: boolean;
  skipCopy: boolean;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { db: 'freellm', writeEnv: false, showUrl: false, skipCopy: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') opts.db = argv[++i] ?? '';
    else if (a === '--write-env') opts.writeEnv = true;
    else if (a === '--show-url') opts.showUrl = true;
    else if (a === '--no-copy') opts.skipCopy = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: npm run db:switch [-- --db <name>] [--write-env] [--show-url] [--no-copy]');
      process.exit(0);
    } else throw new Error(`Unknown option: ${a}`);
  }
  if (!DB_NAME_RE.test(opts.db)) throw new Error(`Invalid database name "${opts.db}" (letters, digits, _; must not start with a digit)`);
  return opts;
}

/** Prompt without echoing the answer (the URL carries a password). */
function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error('No terminal to prompt in: set NEW_DATABASE_URL (and OLD_DATABASE_URL) instead');
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    let prompted = false;
    out._writeToOutput = (s: string) => {
      if (!prompted) { out.output.write(s); prompted = true; } // the question itself
      else if (s.includes('\n') || s.includes('\r')) out.output.write('\n');
      else out.output.write('*'.repeat(s.length));
    };
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  });
}

function parsePgUrl(raw: string, label: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`${label}: not a valid URL`); }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${label}: expected postgres:// or postgresql://, got ${url.protocol}//`);
  }
  if (!url.hostname) throw new Error(`${label}: missing host`);
  return url;
}

/** Same URL, other database. */
function withDatabase(url: URL, db: string): URL {
  const copy = new URL(url.toString());
  copy.pathname = '/' + db;
  return copy;
}

function mask(url: URL): string {
  const copy = new URL(url.toString());
  if (copy.password) copy.password = '****';
  return copy.toString();
}

async function connect(url: URL): Promise<pg.Client> {
  const client = new pg.Client({ ...pgConnectionConfig(url.toString()), connectionTimeoutMillis: 15_000 });
  try {
    await client.connect();
  } catch (err) {
    const msg = (err as Error).message;
    // SQLSTATE codes first: the server localizes its messages.
    const code = (err as { code?: string }).code;
    let hint = '';
    if (code === '28P01' || code === '28000') {
      hint = '\n  → identifiant ou mot de passe refusé';
    } else if (code === '3D000') {
      hint = '\n  → cette base n\'existe pas sur le serveur';
    } else if (/self[- ]signed|unable to verify|certificate/i.test(msg)) {
      hint = '\n  → certificat TLS non vérifiable : ajoutez ?sslmode=no-verify à l\'URL (chiffré, non authentifié)';
    } else if (/does not support SSL|SSL off|server does not support/i.test(msg)) {
      hint = '\n  → le serveur n\'accepte pas TLS : ajoutez ?sslmode=disable (réseau privé uniquement)';
    } else if (/password authentication failed/i.test(msg)) {
      hint = '\n  → identifiant ou mot de passe refusé';
    }
    throw new Error(`Connexion impossible à ${mask(url)} : ${msg}${hint}`);
  }
  return client;
}

async function ensureDatabase(serverUrl: URL, db: string): Promise<'created' | 'exists'> {
  // Connect to the database named in the URL, or to the `postgres` maintenance
  // DB when the URL names none (or already names the target).
  const urlDb = decodeURIComponent(serverUrl.pathname.replace(/^\//, ''));
  const adminUrl = urlDb && urlDb !== db ? serverUrl : withDatabase(serverUrl, 'postgres');
  let admin: pg.Client;
  try {
    admin = await connect(adminUrl);
  } catch (err) {
    // No access to the admin DB (managed hosts often forbid `postgres`): if
    // the target itself is reachable it already exists, which is all we need.
    const probe = await connect(withDatabase(serverUrl, db)).catch(() => null);
    if (probe) { await probe.end(); return 'exists'; }
    throw err;
  }
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [db]);
    if (rowCount) return 'exists';
    try {
      // Identifier validated by DB_NAME_RE; quoting keeps the exact case.
      await admin.query(`CREATE DATABASE "${db}"`);
    } catch (err) {
      const msg = (err as Error).message;
      // Most often the user may not create databases but owns the one named
      // in the URL: storing the single snapshot table there is fine.
      const reuse = urlDb && urlDb !== db
        ? `relancez avec --db ${urlDb} pour utiliser la base de l'URL, ou `
        : '';
      throw new Error(
        `Création de la base "${db}" refusée : ${msg}\n` +
        `  → ${reuse}faites créer la base par un administrateur (CREATE DATABASE ${db} OWNER <utilisateur>;) puis relancez`,
      );
    }
    return 'created';
  } finally {
    await admin.end();
  }
}

interface SnapshotRow { id: string; data: Buffer; sha256: string; size_bytes: number; updated_at: Date }

async function copySnapshots(from: pg.Client, to: pg.Client): Promise<{ copied: string[]; kept: string[] }> {
  const exists = await from.query('SELECT to_regclass($1) AS t', [SNAPSHOT_TABLE]);
  if (!exists.rows[0]?.t) return { copied: [], kept: [] };
  const { rows } = await from.query<SnapshotRow>(
    `SELECT id, data, sha256, size_bytes, updated_at FROM ${SNAPSHOT_TABLE}`,
  );
  const copied: string[] = [];
  const kept: string[] = [];
  for (const r of rows) {
    // Never replace a snapshot the new server already holds in a newer state
    // (the app may already be running against it).
    const res = await to.query(
      `INSERT INTO ${SNAPSHOT_TABLE} (id, data, sha256, size_bytes, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, sha256 = EXCLUDED.sha256,
             size_bytes = EXCLUDED.size_bytes, updated_at = EXCLUDED.updated_at
         WHERE ${SNAPSHOT_TABLE}.updated_at < EXCLUDED.updated_at`,
      [r.id, r.data, r.sha256, r.size_bytes, r.updated_at],
    );
    (res.rowCount ? copied : kept).push(r.id);
  }
  return { copied, kept };
}

/** Set DATABASE_URL in the .env file, keeping every other line. */
function writeEnv(url: URL): void {
  const line = `DATABASE_URL=${url.toString()}`;
  let content = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
  if (/^\s*DATABASE_URL=.*$/m.test(content)) {
    content = content.replace(/^\s*DATABASE_URL=.*$/m, line);
  } else {
    content += (content && !content.endsWith('\n') ? '\n' : '') + line + '\n';
  }
  fs.writeFileSync(ENV_PATH, content, { mode: 0o600 });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  const newRaw = process.env.NEW_DATABASE_URL
    || await askHidden('URL du nouveau serveur PostgreSQL (postgresql://user:motdepasse@hote:5432) : ');
  const serverUrl = parsePgUrl(newRaw, 'Nouvelle URL');
  const targetUrl = withDatabase(serverUrl, opts.db);

  console.log(`\n1/4 Base "${opts.db}" sur ${serverUrl.host}…`);
  const state = await ensureDatabase(serverUrl, opts.db);
  console.log(state === 'created' ? '    créée.' : '    existe déjà, conservée.');

  console.log('2/4 Table des snapshots…');
  const target = await connect(targetUrl);
  try {
    await target.query(SNAPSHOT_TABLE_DDL);
    console.log(`    ${SNAPSHOT_TABLE} prête.`);

    console.log('3/4 Copie des données depuis l\'ancienne base…');
    const oldRaw = opts.skipCopy ? ''
      : process.env.OLD_DATABASE_URL
        ?? (process.stdin.isTTY ? await askHidden('    Ancienne DATABASE_URL (Entrée pour ignorer) : ') : '');
    if (!oldRaw) {
      console.log('    ignorée : au premier démarrage, le serveur partira de son état local et l\'enverra ici.');
    } else {
      const oldUrl = parsePgUrl(oldRaw, 'Ancienne URL');
      try {
        const source = await connect(oldUrl);
        try {
          const { copied, kept } = await copySnapshots(source, target);
          if (!copied.length && !kept.length) console.log('    aucun snapshot dans l\'ancienne base.');
          if (copied.length) console.log(`    copié : ${copied.join(', ')}`);
          if (kept.length) console.log(`    déjà plus récent ici, conservé : ${kept.join(', ')}`);
        } finally {
          await source.end();
        }
      } catch (err) {
        // The old server being unreachable (quota, deleted) must not block the
        // move: the new database is ready, only the history is missing.
        console.warn(`    ⚠ copie impossible : ${(err as Error).message}`);
        console.warn('    La nouvelle base est prête mais vide ; relancez plus tard avec l\'ancienne URL pour reprendre les données.');
      }
    }

    const { rows } = await target.query<{ id: string; size_bytes: number; updated_at: Date }>(
      `SELECT id, size_bytes, updated_at FROM ${SNAPSHOT_TABLE} ORDER BY id`,
    );
    console.log('4/4 Vérification…');
    if (!rows.length) console.log('    connexion OK, aucun snapshot pour l\'instant.');
    for (const r of rows) {
      console.log(`    snapshot "${r.id}" : ${r.size_bytes} octets (gzip), ${r.updated_at.toISOString()}`);
    }
  } finally {
    await target.end();
  }

  if (opts.writeEnv) {
    writeEnv(targetUrl);
    console.log(`\nDATABASE_URL écrite dans ${ENV_PATH}`);
  }
  console.log('\nTerminé. Mettez cette valeur dans DATABASE_URL sur l\'hébergeur, puis redémarrez le serveur :');
  console.log(`  DATABASE_URL=${opts.showUrl ? targetUrl.toString() : mask(targetUrl)}`);
  if (!opts.showUrl) console.log('  (mot de passe masqué ; --show-url pour l\'afficher en clair)');
  console.log('Gardez le même ENCRYPTION_KEY, sinon les clés stockées deviennent illisibles.');
}

main().catch((err) => {
  console.error(`\n✖ ${(err as Error).message}`);
  process.exit(1);
});
