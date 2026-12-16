import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../runtime/paths.mjs';

// Original, zero-trademark geometric SVG mascot avatars rendered cleanly at any DPI.
// Users may optionally drop custom <key>.webp / .png / .jpg images into ~/.agent-collab/avatars/.
const SAFE_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const SAFE_KEY_RE = /^[a-zA-Z0-9_-]{1,48}$/;

function cleanColor(hex, fallback = '#60a5fa') {
  return SAFE_COLOR_RE.test(String(hex || '')) ? String(hex) : fallback;
}

const MIME_BY_EXT = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

function loadCustomAvatarDataUri(avatarKey, dataDir) {
  const key = String(avatarKey || '').trim();
  if (!SAFE_KEY_RE.test(key)) return null;
  const dir = path.join(resolveDataDir(dataDir), 'avatars');
  if (!fs.existsSync(dir)) return null;
  for (const ext of ['.webp', '.png', '.jpg', '.jpeg']) {
    const file = path.join(dir, `${key}${ext}`);
    if (fs.existsSync(file)) {
      try {
        const buf = fs.readFileSync(file);
        if (buf.length > 0 && buf.length <= 512 * 1024) {
          return `data:${MIME_BY_EXT[ext]};base64,${buf.toString('base64')}`;
        }
      } catch {}
    }
  }
  return null;
}

const ICON_PATHS = {
  owl: '<circle cx="14.5" cy="18" r="3.4" fill="#0f172a"/><circle cx="25.5" cy="18" r="3.4" fill="#0f172a"/><circle cx="14.5" cy="18" r="1.4" fill="#fff"/><circle cx="25.5" cy="18" r="1.4" fill="#fff"/><path d="M18 22.5 L20 25.5 L22 22.5 Z" fill="#fbbf24"/><path d="M10 12 L15 14 M30 12 L25 14" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/>',
  fox: '<path d="M11 11 L16 17 L11 19 Z M29 11 L24 17 L29 19 Z" fill="#fff" opacity="0.9"/><circle cx="15.5" cy="20" r="1.9" fill="#0f172a"/><circle cx="24.5" cy="20" r="1.9" fill="#0f172a"/><path d="M18 24.5 L20 26.8 L22 24.5 Z" fill="#0f172a"/>',
  cat: '<path d="M11 16 L13 10 L18 14 Z M29 16 L27 10 L22 14 Z" fill="#fff" opacity="0.92"/><circle cx="15.5" cy="20.5" r="2" fill="#0f172a"/><circle cx="24.5" cy="20.5" r="2" fill="#0f172a"/><path d="M17.5 24.5 Q20 26.8 22.5 24.5" fill="none" stroke="#0f172a" stroke-width="1.8" stroke-linecap="round"/>',
  bear: '<circle cx="12.5" cy="13" r="3.6" fill="#fff" opacity="0.88"/><circle cx="27.5" cy="13" r="3.6" fill="#fff" opacity="0.88"/><circle cx="15.5" cy="19.5" r="1.9" fill="#0f172a"/><circle cx="24.5" cy="19.5" r="1.9" fill="#0f172a"/><ellipse cx="20" cy="24" rx="3.4" ry="2.4" fill="#fff" opacity="0.92"/><circle cx="20" cy="23.3" r="1.1" fill="#0f172a"/>',
  bot: '<rect x="11" y="13" width="18" height="14" rx="4.5" fill="#fff" opacity="0.92"/><circle cx="16.2" cy="19.8" r="2" fill="#0f172a"/><circle cx="23.8" cy="19.8" r="2" fill="#0f172a"/><path d="M20 9.5 V13" stroke="#fff" stroke-width="2" stroke-linecap="round"/><circle cx="20" cy="9" r="1.6" fill="#fbbf24"/>',
  spark: '<path d="M20 8.5 L22.9 17.1 L31.5 20 L22.9 22.9 L20 31.5 L17.1 22.9 L8.5 20 L17.1 17.1 Z" fill="#fff" opacity="0.95"/>',
  wolf: '<path d="M11 18 L13 10 L18 15 H22 L27 10 L29 18 L25 27 H15 Z" fill="#fff" opacity="0.9"/><circle cx="16" cy="19.5" r="1.8" fill="#0f172a"/><circle cx="24" cy="19.5" r="1.8" fill="#0f172a"/><path d="M18.2 24 L20 25.8 L21.8 24 Z" fill="#0f172a"/>',
  user: '<circle cx="20" cy="15.5" r="5" fill="#fff" opacity="0.94"/><path d="M11.5 29 C12.5 23.5 16 21.5 20 21.5 C24 21.5 27.5 23.5 28.5 29" fill="#fff" opacity="0.94"/>',
};

export function buildAvatarDataUri(avatarKey = 'bot', color = '#60a5fa', options = {}) {
  const custom = loadCustomAvatarDataUri(avatarKey, options.dataDir);
  if (custom) return custom;
  const bg = cleanColor(color, '#60a5fa');
  const icon = ICON_PATHS[avatarKey] || ICON_PATHS.bot;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg}"/><stop offset="100%" stop-color="${bg}" stop-opacity="0.72"/></linearGradient></defs><rect width="40" height="40" rx="20" fill="url(#g)"/>${icon}</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}
