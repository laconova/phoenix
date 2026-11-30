'use strict';
// The mark-engine registry entry (Art. 50 step M2b): what "Install" in Settings -> Content marking builds, and the pure helpers around it.
// NOT in workflows.js — it must never show up in the Library or a stage picker. downloader.js consumes ENTRY (install.target 'mark-engine');
// marking/engine.js reads the build marker it writes (MARKER_NAME / markerBody). Everything here is pure: never throws, no disk writes.

const path = require('path');
const crypto = require('crypto');

const MARKER_NAME = '.phoenix-acquired.json';   // same name as downloader.js MARKER_NAME

const PINS = [
  'aiohappyeyeballs==2.7.1', 'aiohttp==3.14.5', 'aiosignal==1.4.0', 'anyio==4.16.0', 'attrs==26.1.0', 'audioseal==0.2.1', 'av==19.0.2', 'certifi==2026.10.23',
  'cffi==2.1.1', 'charset-normalizer==3.5.2', 'click==8.5.1', 'colorama==0.4.6', 'einops==0.8.2', 'filelock==4.2.4', 'frozenlist==1.8.0', 'fsspec==2026.9.0',
  'h11==0.16.0', 'hf-xet==1.8.0', 'httpcore2==2.16.2', 'httpx2==2.16.2', 'huggingface_hub==2.4.0', 'idna==3.20', 'ImageIO==2.38.2', 'Jinja2==3.1.6',
  'lazy-loader==0.6', 'lightning==2.6.6', 'lightning-utilities==0.15.3', 'lpips==0.1.4', 'MarkupSafe==3.0.3', 'mpmath==1.3.0', 'multidict==7.2.1',
  'networkx==3.7', 'numpy==2.5.4', 'omegaconf==2.4.0', 'opencv-python-headless==5.1.0.95', 'packaging==26.3', 'pandas==3.1.1', 'pillow==13.0.0',
  'propcache==0.5.4', 'pycocotools==2.0.11', 'pycparser==3.12', 'python-dateutil==4.0.0', 'pytorch-lightning==2.6.6', 'pytorch-msssim==1.0.0',
  'PyWavelets==1.10.0', 'PyYAML==6.0.3', 'requests==2.34.2', 'safetensors==0.8.0', 'scikit-image==0.26.0', 'scipy==1.18.1', 'setuptools==78.1.0', 'six==1.17.0',
  'soundfile==0.14.0', 'sympy==1.14.0', 'tifffile==2026.11.16', 'timm==0.9.16', 'torchmetrics==1.9.0', 'tqdm==4.70.1', 'trustmark==0.9.2', 'truststore==0.10.5',
  'typing_extensions==4.16.0', 'tzdata==2026.6', 'urllib3==2.8.0', 'yarl==1.25.1',
];

const ENTRY = {
  id: 'mark-engine', label: 'Content marking', stage: 'marking', builtin: true,
  description: 'Invisible watermark for every output (EU AI Act Art. 50): TrustMark (images), VideoSeal (video), AudioSeal (audio).',
  install: {
    target: 'mark-engine', license: 'MIT (TrustMark 0.9.2, VideoSeal 1.0, AudioSeal 0.2.1)', vram_gb: 2,
    engine: {
      id: 'mark-engine', python: '3.12', venv: 'venv',
      torch: {
        pkgs: ['torch==2.15.0', 'torchvision==0.29.2', 'torchaudio==2.11.1'],
        index: { cpu: 'https://download.pytorch.org/whl/cpu', cuda: 'https://download.pytorch.org/whl/cu132' },
      },
      pins: PINS,
      repo: { url: 'https://github.com/facebookresearch/videoseal.git', commit: 'f12875a9b5e711e0c6e2dc3a22aca18231ce4a1a', dir: 'videoseal' },
      env: { PYTHONUTF8: '1', NO_TORCH_COMPILE: '1' },
      size_gb: { cpu: 2.2, cuda: 6.0 },   // measured 19.11.: CPU 1.69 GB (Win) / 2.12 GB (Linux); GPU 4.2 GB (Win, cu132); Linux GPU not measured
      licenses: [
        { name: 'TrustMark', license: 'MIT', url: 'https://github.com/adobe/trustmark' },
        { name: 'VideoSeal', license: 'MIT', url: 'https://github.com/facebookresearch/videoseal' },
        { name: 'AudioSeal', license: 'MIT', url: 'https://github.com/facebookresearch/audioseal' },
      ],
    },
  },
};

// The line shown in Settings and (once per process) on the first unmarked output.
const HINT = 'Outputs are signed but not watermarked — install content marking in Settings → Content marking.';

// 'cuda' only for 'cuda'; 'auto', garbage, undefined -> 'cpu'
function normDevice(d) { return d === 'cuda' ? 'cuda' : 'cpu'; }

// Any change of a pin, the torch family, the python version or the commit changes it.
function pinsId() {
  const e = ENTRY.install.engine;
  const body = JSON.stringify({ python: e.python, torch: e.torch.pkgs, pins: e.pins, repo: { url: e.repo.url, commit: e.repo.commit } });
  return 'mark1:' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 16);
}
function buildId(device) { return pinsId() + ':' + normDevice(device); }

function relList(v) { return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []; }
function markerBody(o) {
  const a = o && typeof o === 'object' ? o : {};
  const w = a.weights && typeof a.weights === 'object' ? a.weights : {};
  const e = ENTRY.install.engine;
  return {
    target: 'mark-build', state: 'ok', pinsId: pinsId(), buildId: buildId(a.device), device: normDevice(a.device),
    python: e.python, torch: e.torch.pkgs.slice(), pins: e.pins.slice(), commit: e.repo.commit,
    weights: { image: relList(w.image), audio: relList(w.audio), video: relList(w.video) },
    at: new Date().toISOString(),
  };
}

// The ONE build-identity check (status, plan): a Phoenix build marker that is ok, current in its pins, and whose buildId agrees with its own device.
// device given = it must also be that device.
function markerReady(marker, device) {
  try {
    const m = marker;
    if (!m || typeof m !== 'object' || m.target !== 'mark-build' || m.state !== 'ok') return false;
    if (m.device !== 'cpu' && m.device !== 'cuda') return false;
    if (m.pinsId !== pinsId() || m.buildId !== pinsId() + ':' + normDevice(m.device)) return false;
    if (device !== undefined && m.device !== normDevice(device)) return false;
    const w = m.weights;   // M3a: an empty weight list is not a build — image, audio and video must each list at least one file
    if (!w || typeof w !== 'object') return false;
    for (const k of ['image', 'audio', 'video']) if (!Array.isArray(w[k]) || !w[k].length) return false;
    return true;
  } catch (_) { return false; }
}

const OWNER_NAME = '.phoenix-mark-engine.json';   // written by the installer before its first fetch: Remove only touches a root that carries it (or a valid build marker)

function defaultRoot() { return path.join(__dirname, '..', 'mark-engine'); }

function str(v) { return typeof v === 'string' ? v.trim() : ''; }
// marking.engine.root (legacy/dev override) || markInstall.root || ''. Runtime uses ONLY this (no default): an empty config stays "no engine".
function configuredRoot(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const m = c.marking && typeof c.marking === 'object' && c.marking.engine && typeof c.marking.engine === 'object' ? c.marking.engine : null;
  const mi = c.markInstall && typeof c.markInstall === 'object' ? c.markInstall : null;
  return (m && str(m.root)) || (mi && str(mi.root)) || '';
}

module.exports = { ENTRY, MARKER_NAME, OWNER_NAME, HINT, markerReady, normDevice, pinsId, buildId, markerBody, defaultRoot, configuredRoot };
