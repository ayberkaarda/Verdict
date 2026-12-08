import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Tauri CLI 2.13.0's x86_64 cache layout. The output plugin uses the separately pinned
// type-2 runtime through LDAI_RUNTIME_FILE, so appimagetool has no runtime to download.
const PINNED_APPIMAGE_TOOLS = {
  appRun: {
    cachePath: 'AppRun-x86_64',
    url: 'https://github.com/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64',
    sha256: 'f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f',
  },
  linuxdeploy: {
    cachePath: 'linuxdeploy-07333c6-x86_64/linuxdeploy-07333c6-x86_64.AppImage',
    url: 'https://github.com/tauri-apps/binary-releases/releases/download/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage',
    sha256: '36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62',
  },
  appimagePlugin: {
    cachePath: 'linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage',
    url: 'https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/1-alpha-20250213-1/linuxdeploy-plugin-appimage-x86_64.AppImage',
    sha256: '992d502a248e14ab185448ddf6f6e7d25558cb84d4623c354c3af350c25fccb3',
  },
  runtime: {
    cachePath: 'runtime-x86_64',
    url: 'https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64',
    sha256: '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d',
  },
};

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function cacheTool(cache, tool) {
  const path = join(cache, tool.cachePath);
  const cached = await readFile(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (cached !== undefined && sha256(cached) === tool.sha256) {
    await chmod(path, 0o755);
    return;
  }

  const response = await fetch(tool.url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${tool.url}: HTTP ${String(response.status)}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = sha256(bytes);
  if (actual !== tool.sha256) {
    throw new Error(`${tool.cachePath}: expected SHA-256 ${tool.sha256}, got ${actual}`);
  }

  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o755 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function appImageEnvironment(cacheHome) {
  if (process.arch !== 'x64') throw new Error('AppImage tool pins are for Linux x86_64');
  // With useLocalToolsDir off, Tauri resolves its Linux tools under XDG_CACHE_HOME/tauri.
  const cache = join(cacheHome, 'tauri');
  await Promise.all(Object.values(PINNED_APPIMAGE_TOOLS).map((tool) => cacheTool(cache, tool)));
  return {
    ...process.env,
    XDG_CACHE_HOME: cacheHome,
    // linuxdeploy and its plugins are AppImages; hosted runners have no FUSE.
    APPIMAGE_EXTRACT_AND_RUN: '1',
    LDAI_RUNTIME_FILE: join(cache, PINNED_APPIMAGE_TOOLS.runtime.cachePath),
  };
}
