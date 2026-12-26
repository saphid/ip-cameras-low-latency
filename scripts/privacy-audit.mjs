#!/usr/bin/env node
/**
 * Automated Privacy & Secret Leak Auditor for Open-Source Publication.
 *
 * Scans all git-tracked files (via `git ls-files`, falling back to workspace walk
 * before `git init`) and exits non-zero if any private IPs, tailnet hostnames,
 * hardcoded home paths, 1Password references, MAC addresses, private keys, JWTs,
 * media captures, or hardcoded regional timezones are detected.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const IGNORED_DIRS = new Set(['.git', '.venv', 'venv', 'node_modules', '__pycache__', 'tmp']);
const FORBIDDEN_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.mp4', '.mkv', '.mov', '.ts', '.h264', '.h265', '.hevc',
  '.pem', '.key', '.p12', '.pfx',
]);

const DOC_PLACEHOLDER_IPS = new Set(['192.168.1.50', '192.168.1.100']);
const DOC_PATH_PREFIXES = ['.env.example', 'README.md', 'docs/', 'deploy/'];
const SYNTHETIC_MACS = new Set(['aa-bb-cc-dd-ee-ff', '00:11:22:33:44:55', 'aa:bb:cc:dd:ee:ff']);

function isDocPath(relPath) {
  return DOC_PATH_PREFIXES.some((p) => relPath === p || relPath.startsWith(p));
}

function collectFiles() {
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (inside === 'true') {
      const tracked = execFileSync('git', ['ls-files', '-z'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      })
        .split('\0')
        .filter(Boolean);
      if (tracked.length > 0) {
        return { mode: 'git-tracked', files: tracked };
      }
    }
  } catch {
    // Not a git repo yet; fall back to workspace walk
  }

  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        files.push(path.relative(REPO_ROOT, abs).split(path.sep).join('/'));
      }
    }
  };
  walk(REPO_ROOT);
  files.sort();
  return { mode: 'workspace-walk', files };
}

const RULES = [
  {
    name: 'cgnat-tailscale-ip',
    re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
  },
  {
    name: 'rfc1918-private-ip',
    re: /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
    allow(match, relPath) {
      return isDocPath(relPath) && DOC_PLACEHOLDER_IPS.has(match);
    },
  },
  {
    name: 'tailscale-domain',
    re: /\b[a-z0-9-]+\.ts\.net\b/gi,
  },
  {
    name: 'nabu-casa-domain',
    re: /\b[a-z0-9-]+\.ui\.nabu\.casa\b/gi,
  },
  {
    name: 'hardcoded-home-path',
    re: /(?:\/home\/[a-zA-Z0-9._-]+\/|\/Users\/[a-zA-Z0-9._-]+\/)/g,
  },
  {
    name: 'secret-manager-uri',
    re: new RegExp(`(?:${'op'}://|vault://|${'op'}-agent\\b)`, 'gi'),
  },
  {
    name: 'mac-address',
    re: /\b(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}\b/g,
    allow(match, relPath) {
      if (relPath === 'scripts/privacy-audit.mjs') return true;
      return SYNTHETIC_MACS.has(match.toLowerCase());
    },
  },
  {
    name: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    name: 'jwt-or-bearer-token',
    re: /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g,
  },
  {
    name: 'hardcoded-tapo-credentials-url',
    re: /tapo:\/\/([^:\s<]+):([^@\s>]+)@([^\s"'`]+)/gi,
    allow(match) {
      return /tapo:\/\/(?:user|your-|mock|example)/i.test(match);
    },
  },
  {
    name: 'hardcoded-regional-timezone',
    re: /\bAustralia\/[A-Za-z_]+\b/g,
  },
  {
    name: 'personal-email',
    re: /\b[A-Za-z0-9._%+-]+@(?!example\.com\b|example\.org\b|localhost\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
];

// Optional extra patterns passed via env (never committed in source)
if (process.env.PRIVACY_AUDIT_EXTRA_PATTERNS) {
  for (const raw of process.env.PRIVACY_AUDIT_EXTRA_PATTERNS.split(',').map((s) => s.trim()).filter(Boolean)) {
    RULES.push({ name: `custom(${raw})`, re: new RegExp(raw, 'gi') });
  }
}

function main() {
  const { mode, files } = collectFiles();
  const findings = [];

  for (const relPath of files) {
    const base = path.basename(relPath);
    if ((base === '.env' || base.startsWith('.env.')) && base !== '.env.example') {
      findings.push({ file: relPath, line: 0, rule: 'secret-env-file', match: base });
      continue;
    }
    const ext = path.extname(relPath).toLowerCase();
    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      findings.push({ file: relPath, line: 0, rule: 'forbidden-binary-or-media', match: ext });
      continue;
    }

    const abs = path.join(REPO_ROOT, relPath);
    if (!fs.existsSync(abs)) continue;
    const buf = fs.readFileSync(abs);
    // Skip binary files if any
    if (buf.includes(0)) continue;

    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of RULES) {
        if (relPath === 'scripts/privacy-audit.mjs' && rule.name !== 'cgnat-tailscale-ip' && rule.name !== 'tailscale-domain') {
          // Do not self-match regex definitions inside this auditor script itself
          continue;
        }
        rule.re.lastIndex = 0;
        let m;
        while ((m = rule.re.exec(line)) !== null) {
          if (rule.allow && rule.allow(m[0], relPath, line)) continue;
          findings.push({
            file: relPath,
            line: i + 1,
            rule: rule.name,
            match: m[0],
          });
        }
      }
    }
  }

  if (findings.length > 0) {
    console.error(`PRIVACY AUDIT FAILED (${findings.length} finding(s) across ${files.length} ${mode} files):`);
    for (const f of findings) {
      const detail = process.env.CI ? '' : `: ${f.match}`;
      console.error(`  - ${f.file}${f.line ? `:${f.line}` : ''} [${f.rule}]${detail}`);
    }
    process.exit(1);
  }

  console.log(`PRIVACY AUDIT PASSED: 0 findings across ${files.length} files (${mode}).`);
}

main();
