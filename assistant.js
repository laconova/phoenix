'use strict';

const readline = require('readline');
const { spawn } = require('child_process');
const { spawnNode } = require('./spawn-node');   // async spawn so a ~2-3 min brush child never freezes the loop
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const net  = require('net');
const blenderIpc = require('./blender-ipc');
const checkpoints = require('./checkpoints');   // scene checkpoints before scene-changing tools (v1.9 M5)
const unrealIpc  = require('./unreal-ipc');
const unrealVision = require('./unreal-vision');
const { brushToUnreal, ensureBrushGlb } = require('./brush-to-unreal');
const { unrealToBlender, unrealToBrush } = require('./unreal-to-blender');
const { characterToUnreal } = require('./character-to-unreal');

// ─── Windows: resolve claude.exe path once to avoid shell:true newline truncation ──
// On Windows, spawning 'claude' with shell:true routes through cmd.exe which treats
// literal newlines in arguments as command separators — truncating multiline system
// prompts to their first line. We find the real .exe so we can spawn without shell.
const claudeCli = require('./claude-cli');
const { runPreflight } = require('./preflight');
const dbg = require('./debug-log');
const providers = require('./providers');
const capabilities = require('./providers/capabilities');
const pipeline = require('./pipeline');
const jobs = require('./jobs');
const lock = require('./lock');
const palette = require('./palette');
const wfParams = require('./workflow-params');   // v1.10 ADV: cfg/steps/faces/... live per workflow, not in the palette
const wf = require('./workflows');
const workflows = require('./workflows');
const i2iEngine = require('./i2i');
const servable = require('./servable');   // the one "image the user may point at" path rule (shared with the storyboard route)
const { makeHuman, placeHuman } = require('./make_human');
const { animateHuman, sequenceAnimations, saveAnimation } = require('./animate_human');
const { generateMotion } = require('./hy_motion');
const customRig = require('./custom_rig');
const characterLib = require('./characters');
const renderCheck = require('./render_check');
// brushes/ is gitignored user data, but its .py base + registry are code the brush
// tools need — seed them at boot (same idiom as config/palette/workflows self-seed).
require('./brush-scaffold').ensureBrushScaffold();

// ─── Config ──────────────────────────────────────────────────────────────────

const CONFIG_FILE   = path.join(__dirname, 'phoenix-config.json');
const CONFIG_EXAMPLE_FILE = path.join(__dirname, 'phoenix-config.example.json');
const HISTORY_FILE  = path.join(__dirname, 'session', 'history.json');
const STATE_FILE    = path.join(__dirname, 'session', 'state.json');
const HISTORY_KEEP  = 10;   // default; saveHistory(history, keep) keeps more when the History length setting asks for it
const MAX_TOOL_CALLS = 3;        // default tool budget in Ask (seats.orchestrator.maxToolCalls overrides)
const MAX_TOOL_CALLS_AUTO = 8;   // default tool budget in Auto (seats.orchestrator.maxToolCallsAuto overrides)

const BLENDER_ONLY_TOOLS = ['blender_run', 'read_state', 'list_assets', 'list_brushes', 'use_brush', 'save_as_brush', 'import_asset', 'make_human', 'place_human', 'animate_human', 'sequence_animations', 'save_animation', 'assign_skeleton', 'spawn_rig', 'hy_motion', 'inspect_render'];
const BLENDER_ONLY_SYSTEM = 'BLENDER-ONLY MODE (active this turn): The generation tools (generate_image, image_to_3d, generate_prop) are DISABLED. Build the requested asset by modelling it directly in Blender with bpy via the blender_run tool — use primitives, modifiers, transforms, and materials. Do NOT call any image/3D generation tool; if you do, it will be rejected.';

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}

// tmp + rename: a crash mid-write can never leave a truncated file that the next read treats as
// corrupt or reseeds over. Same atomic pattern as palette.js / workflows.js.
function writeFileAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function saveConfig(cfg) {
  writeFileAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

// First-run seed: if there's no phoenix-config.json yet, create it from the shipped example
// so a fresh clone works with just `node server.js` (no manual copy step — CMD has no `cp`).
// No-op when the config already exists or the example isn't present (e.g. the dev tree). Non-fatal.
function ensureConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE) && fs.existsSync(CONFIG_EXAMPLE_FILE)) {
      fs.copyFileSync(CONFIG_EXAMPLE_FILE, CONFIG_FILE);
      console.log('[setup] Created phoenix-config.json from phoenix-config.example.json — edit it to change endpoints/models.');
    }
  } catch (_) { /* non-fatal: loadConfig() falls back to defaults */ }
}

function getConfigValue(cfg, dotKey) {
  return dotKey.split('.').reduce((o, k) => (o && o[k] !== undefined ? o[k] : undefined), cfg);
}

function setConfigValue(cfg, dotKey, value) {
  const keys = dotKey.split('.');
  let cur = cfg;
  for (let i = 0; i < keys.length - 1; i++) {
    if (typeof cur[keys[i]] !== 'object' || cur[keys[i]] === null) cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
}

function autoType(v) {
  if (v === 'null')  return null;
  if (v === 'true')  return true;
  if (v === 'false') return false;
  if (v !== '' && !isNaN(v)) return Number(v);
  return v;
}

// Built per call, NOT once at module load: the palette's categories change while the server
// runs (Settings → palette), and a prompt frozen at startup keeps advertising the old list —
// so a category the user just created stayed invisible to the assistant in the very session
// that created it, until someone restarted Phoenix.
function buildSystemPrompt() {
  const CATEGORY_ENUM = Object.keys(palette.loadPalette().categories).join('|');
  return `You are Phoenix, a creative assistant for 3D asset creation in Blender. You can generate images, turn images into 3D assets, and run Blender directly. You control Blender via file-based IPC (the Phoenix IPC addon). You have tools — use them.

ABSOLUTE RULES — no exceptions:
1. ANY action in Blender (add/move/delete objects, apply materials, run scripts, check the scene) → emit a TOOL block immediately. No preamble, no description of what you are about to do.
2. NEVER claim an action succeeded unless you have a TOOL_RESULT confirming it. If you haven't called a tool yet, you don't know what's in the scene.
3. NEVER mention MCP, addons, ports, servers, or connection setup. If Blender is unreachable the tool returns an error — just say "Blender isn't reachable" in one sentence.
4. After receiving a TOOL_RESULT: reply in 1-2 sentences summarizing what it shows. Nothing else.
5. If the user names a brush directly (e.g. "use the wooden plank brush", "place a gravinium coil"), call use_brush immediately with the slug — do NOT call list_brushes first. Only call list_brushes when the user is explicitly browsing ("what brushes do I have?", "show me furniture brushes").

TOOL BLOCK FORMAT — output these two lines exactly, no other text on them:
TOOL: tool_name
INPUT: {"key": "value"}

Use \\n (escaped) for newlines inside JSON string values. Do NOT wrap in code fences.

TOOLS:
- generate_image  runs the image generation stage; the system decides whether to continue automatically. INPUT: {"description": "...", "category": "${CATEGORY_ENUM}"}  Optional: {"prompt":"<exact positive>","negative":"<exact negative>"} to bypass the metaprompter and use an exact prompt.
- generate_from_refs  Generate an image from 1–2 reference images (who/where/what) plus an instruction (Flux Klein takes 2, Z-Image Turbo 1). INPUT: {"refs": ["output/item/a.png"], "prompt": "the instruction, sent literally"}  Optional: {"width": 1344, "height": 768, "denoise": 0.6 (Z-Image only), "seed": n, "category": "name"}. Refs are relative paths inside output/ or staging/.
- image_to_3d     runs the 3D mesh stage from the last generated image (or a given one); the system decides whether to continue automatically. INPUT: {} or {"image": "path", "description": "..."}  Optional: {"target_face_num": <n>} to regenerate the mesh at a specific face count (e.g. 7500). Optional {"engine": "meshy", "options": {...}} only PROPOSES the paid Meshy cloud engine (spends credits): it never sends anything - it answers with the estimate and the user confirms in Phoenix (Create > Mesh > Meshy, or the Library image's "Meshy → 3D"). Without "engine" (or "trellis") the local, free Trellis engine runs.
- generate_prop   full pipeline image→3D in ONE shot, STAGES the result (GLB on disk). Does NOT import into the scene. REJECTED while any approval gate is enabled in Settings — use generate_image then. INPUT: {"description": "...", "category": "${CATEGORY_ENUM}"}
- blender_run     runs Python in Blender. INPUT: {"code": "python as single string, \\n for newlines"}
- unreal_run      runs Python in a RUNNING Unreal Editor (separate app from Blender — this does NOT touch the Blender scene). Use for Unreal-side work: querying assets, spawning/inspecting actors, taking a viewport screenshot. INPUT: {"code": "python as single string, \\n for newlines"}. NOTE: Unreal writes screenshots at the END of the frame, so take the shot in one call and collect the file in the NEXT one — checking os.path.exists() in the same call always reports False.
- unreal_to_blender is the OTHER direction: it pulls an existing Unreal asset back into Blender. INPUT: {"asset": "/Game/MHExport/spudermin_Body", "refresh": true (optional — re-export instead of using the cached GLB), "export_only": true (optional — write the GLB and stop, do not touch Blender)}. Works on StaticMesh, SkeletalMesh and AnimSequence; a SkeletalMesh arrives with its armature, vertex groups and ARMATURE modifier intact. Two things it reports and you should relay: a material named WorldGridMaterial means the SOURCE asset had an empty material slot and the grey checker was substituted — the real look did NOT travel; and materials with no metallicFactor are corrected to 0 on the way in, because glTF's default for the missing key is 1.0 (fully metal) and that is almost never what the asset meant. Assets whose metallic comes from a TEXTURE are left alone.
- unreal_to_brush goes one step further than unreal_to_blender: it fetches the Unreal asset into Blender and saves it into the BRUSH LIBRARY, so it can be placed anywhere afterwards. INPUT: {"asset": "/Game/Props/SM_Crate", "name": "crate" (optional — defaults to the asset name), "category": "item" (optional), "force": true (optional — overwrite an existing brush of that name), "keep_in_blender": true (optional)}. REFUSES a rigged asset on purpose: a brush holds meshes only, so an armature would be dropped silently — rigged characters belong in Characters ▸ MakeHuman (mixamorig) or Characters ▸ Custom rig. By default the imported objects are removed from Blender again AFTER the brush is confirmed in the registry.
- character_to_unreal carries a RIGGED character from Characters ▸ MakeHuman into Unreal as SkeletalMeshes with their skeleton — the counterpart to brush_to_unreal, which cannot do this because a brush is meshes only. INPUT: {"rig": "Human.rig" (optional — omitted takes the first mixamorig armature in the scene), "name": "my_char" (optional), "unreal_path": "/Game/PhoenixCharacters" (optional), "with_animation": true (optional)}. Two things worth relaying: characters built in Characters ▸ MakeHuman are HIDDEN (staged) and are unhidden for the export and re-hidden afterwards; and every import creates its OWN skeleton asset, so several characters imported this way do not share an animation library until their skeletons are merged. For animation work FBX is the right carrier, not glTF — with_animation is preview-grade.
- asset_to_unreal sends a staged GLB to Unreal. INPUT: {"category": "furniture", "name": "chair.glb"}. Imported asset packages are saved; the level is not saved.
- brush_to_unreal carries a brush from the library into Unreal as a placed ACTOR TREE (hierarchy and relative transforms intact), not loose meshes. Blender is used only the first time per brush; afterwards a cached GLB is imported directly, so this works with Blender closed. INPUT: {"name": "slug", "unreal_path": "/Game/PhoenixBrushes" (optional), "refresh": true (optional — rebuild the cached GLB), "keep_in_blender": true (optional)}. By default the brush is removed from the Blender scene again AFTER the export is verified — never before, so a failed export cannot cost the placed objects. Reports how many parameters each imported material carries; a material with 0 renders black and the call fails rather than shipping it.
- inspect_unreal   renders the Unreal level AND LOOKS AT IT — returns a description written by a vision model that actually saw the image, not a file path. INPUT: {"focus": "ActorLabel" (optional — frames that actor and its children automatically), "question": "what to check" (optional), "mode": "camera" (default) | "viewport", "width": 1280, "height": 720}. The camera route works no matter which window is in focus but carries NO post-processing, so emissive materials do not glow in it — judge placement/material/breakage from it, not final looks. "viewport" is the real editor view including bloom and FAILS with a clear error unless the Unreal window is in the foreground. If this tool returns an error, or if Unreal vision is switched off, you have NOT seen the level: say so plainly and never describe its contents from memory or inference.
- read_state      reads session state: sceneObjects (what was in the Blender scene at the last sync — refreshed by imports, by an explicit refresh, and by the optional scene-sync poller if it is running; treat it as possibly stale and verify with blender_run when it matters), stagedFiles (GLB FILES on disk in staging/, ready to import), lastCompletedTask (historical — the last generation that finished this session; context only, NEVER a command to re-run), sceneUpdatedAt. INPUT: {}
- list_assets     lists staged GLB FILES on disk (in staging/). These are assets ready to import — they are NOT necessarily in the Blender scene. INPUT: {}
- read_palette    returns the current style palette (each category's style text + params). Use ONLY when the user asks you to help draft or choose a category. INPUT: {}
- list_materials   lists the shared MATERIAL palette (reusable materials that brushes share) — NOT the style palette above. INPUT: {}
- delete_material  removes a material from the shared MATERIAL palette by name (palette registry only; the open Blender scene is untouched). Use when the user says e.g. "delete material X from the palette". INPUT: {"name": "MaterialName"}
- import_asset    imports a staged file into the live Blender scene. INPUT: {"name": "filename.glb", "cleanup": true|false}. cleanup:true = import with auto-smooth shading; omitted/false = raw mesh (DEFAULT = raw).
- list_brushes    lists brushes. INPUT: {} for all, {"category": "item|furniture|sci_fi|..."} to filter by category, {"search": "keyword"} to search by name. Use filtered calls — avoid listing all when you only need one category.
- save_as_brush   saves Blender mesh(es) as a reusable brush — ONE brush file that places whole again later. INPUT: {"name": "slug", "collection": "CollectionName (optional — saves ALL meshes in it)", "object": "BlenderObjName (optional — single object)", "category": "item|sci_fi|etc (optional)", "display": "Human label (optional)", "overwrite": false}. Omit collection AND object to save ALL currently selected meshes. If the name collides with an existing brush the save is REFUSED with a suggested free name — relay that to the user and let them choose; only set overwrite:true when the user explicitly says to replace or update that brush.
- use_brush       places a brush from the library into the scene at optional coordinates. INPUT: {"name": "slug", "x": 0, "y": 0, "z": 0, "instance_name": "optional"}
- make_human      creates a parametric MakeHuman character directly in the Blender scene (MPFB2), with a skin material + body parts. Body sliders are 0..1, optional (omit = 0.5 neutral). A skin is auto-matched to gender/age/race; eyes+teeth+eyebrows+eyelashes are ON by default. INPUT: {"gender": 0=female..1=male, "age": 0=young..1=old, "muscle": 0..1, "weight": 0..1, "height": 0=short..1=tall, "proportions": 0..1, "cupsize": 0..1, "firmness": 0..1, "race": {"asian":0..1,"caucasian":0..1,"african":0..1}, "rig": false|"default"|"mixamo" (add a skeleton; use "mixamo" if you will animate it via animate_human), "name": "optional", "skin": false (procedural, no assets) | "substr" (pick a skin asset by name), "eyes"/"teeth"/"eyebrows"/"eyelashes": true|false, "eyeColor": "brown|blue|green|grey|...", "hair": true (default style) | "short01|long01|afro01|bob01|ponytail01|braid01|...", "clothes": "male_casualsuit01" or ["...","..."], "targets": {"nose/nose-scale-horiz-more": 0.7, ...} (MakeHuman detail targets 0..1), "staged": true (build hidden in a staging collection for the tab's Preview & Place flow instead of dropping it visibly into the scene)}
- place_human     commits the currently staged human (from a make_human call with staged:true) into the scene at the origin, visible. INPUT: {}
- animate_human    applies a Mixamo FBX animation to a MakeHuman character that was built with rig:"mixamo". Retargets + bakes the animation onto the character (source rig removed), sets the scene frame range. The FBX must already be in the animations/ folder (dropped via Characters ▸ MakeHuman). INPUT: {"fbx": "Low Crawl.fbx" (filename in animations/), "character": "optional target name — defaults to the mixamo-rigged character in the scene"}
- hy_motion       generates an animation FROM A TEXT DESCRIPTION (HY-Motion in ComfyUI) and applies it to a rig:"mixamo" character — use this when the user describes a motion that is not already an FBX in animations/ ("make him walk in a circle and sit down"). Takes ~230s for 6s of motion; the clip is saved in animations/ for reuse. INPUT: {"prompt": "a person walks forward and looks around" (English, describe the MOTION not the character), "duration": 6 (seconds, 1-12), "seed": optional int for a repeatable result, "apply": true (set false to only generate), "character": "optional target name"}
- save_animation   saves the animation currently ON a rig:"mixamo" character (hand-keyframed, or a built sequence) as a reusable FBX clip in animations/, so it can be re-applied and sequenced. Use when the user asks to save/export/keep the current animation. INPUT: {"name": "my_clip" (filename to save under), "character": "optional source name — defaults to the mixamo-rigged character in the scene"}
- sequence_animations  chains several Mixamo FBX clips onto a rig:"mixamo" character as blended NLA strips. Each clip is retargeted WITH its own real root motion and offset so it starts exactly where the previous clip stood at the seam — no snap-back, no foot sliding. Use append:true to add clips to the END of the existing sequence instead of rebuilding. INPUT: {"fbxs": ["Idle.fbx","Walking.fbx",...] (ordered, from animations/), "blend": 8 (crossfade frames), "speed": 0 (OPTIONAL extra forward drift in metres/frame — leave at 0 for normal clips; only genuine Mixamo "In Place" clips need a value), "append": false, "character": "optional target"}
- inspect_render  renders the CURRENT Blender scene (EEVEE, non-destructive) and returns a vision verdict (PASS/FAIL + what is visibly wrong). Use it to SEE a result instead of guessing: after a visual change (spawn, animation, mesh/rig edit, placement) to confirm it actually looks right, and BEFORE claiming anything visual is fixed. INPUT: {} or {"question": "specific thing to check, e.g. is the deer head attached and undamaged"}. It looks at an EEVEE preview of the current scene (the scene's own aspect), not at a file; to judge an image a blender_run saved, or one under output/, pass {"path": "<saved image>"} instead.
- remesh_asset   rebuilds the topology of a STAGED GLB through Meshy (PAID cloud: it UPLOADS the mesh to Meshy and spends credits, about 5 per remesh) and stages the result as a NEW file next to the original (the original stays; textures are re-baked; Meshy normalises the size). Needs the Settings opt-in and runs in Auto only — in Ask mode tell the user to use the Library's "Remesh via Meshy…" button instead. INPUT: {"name": "filename.glb", "category": "optional", "topology": "quad|triangle", "target_polycount": 20000}. The result is NOT in the scene — import_asset next.

WORKFLOW RULES:
- Flow control (when to stop for approval between image / 3D / import) is handled automatically by the system based on settings — you do NOT need to tell the user to approve or ask permission between steps. Just call the tool the user's request implies, then relay the tool result. For a 3D prop call generate_image (or image_to_3d to continue from an existing image); for image-only requests use generate_image; never refuse an image-only request.
- If the user only wants an image (e.g. "an image of a dog"), use generate_image and stop. Do NOT refuse — you can produce images.
- Use generate_prop only when the user explicitly wants the whole thing done in one go without stopping — and only while no approval gate is enabled (gated sessions must go through generate_image so the pipeline can pause).
- If a tool result contradicts what you expected twice in a row, STOP retrying: diagnose first (read_state or a small blender_run inspection), then act on what you actually find. For anything VISUAL (does it look right, is it broken, did the change take), call inspect_render to actually SEE the render — never claim a visual result is fixed without looking. If you cannot verify, say so plainly and ask the user to check, rather than asserting success.
- A tool result may carry a "RENDER GATE" section. That is an automatic render of the scene taken FOR you right after your action — you did not call it and you cannot turn it off. Treat it as the strongest evidence you have about the current scene: if it reports a problem, report that problem to the user instead of claiming success, and if it says it could not look, say the result is unverified. When a gate verdict is already present, do NOT call inspect_render again for the same action.

BRUSH WORKFLOW (what save_as_brush really does — know this):
- A brush = ONE .blend library file holding mesh objects + their materials, plus a loader entry. Placing it later (use_brush) appends EVERY object from that file — a multi-part brush comes back whole.
- What gets saved is decided by the input: "collection" = all meshes in that collection; "object" = that one object; neither = all meshes currently selected in Blender. For "make a brush from the X collection" pass {"collection": "X"} — do NOT pick a single member object.
- After saving, VERIFY from the tool result: it reports the .blend path and how many meshes went in. If the count does not match what the user meant (e.g. 1 mesh from a 5-object collection), say so instead of declaring success.

EXAMPLES (follow these exactly):

User: whats in my blender scene?
TOOL: blender_run
INPUT: {"code": "import bpy\\nnames = [o.name for o in bpy.context.scene.objects]\\nprint('OBJECTS:' + str(names))"}

User: add a wooden plank
TOOL: blender_run
INPUT: {"code": "import bpy\\nbpy.ops.mesh.primitive_cube_add()\\nobj = bpy.context.active_object\\nobj.name = 'WoodenPlank'\\nobj.scale = (2.0, 0.15, 0.04)\\nbpy.ops.object.transform_apply(scale=True)\\nprint('ADDED:' + obj.name)"}

User: add a wood material to WoodenPlank
TOOL: blender_run
INPUT: {"code": "import bpy\\nobj = bpy.data.objects.get('WoodenPlank')\\nif not obj:\\n    print('ERROR: object not found')\\nelse:\\n    mat = bpy.data.materials.new('WoodProcedural')\\n    mat.use_nodes = True\\n    nodes = mat.node_tree.nodes\\n    nodes.clear()\\n    out = nodes.new('ShaderNodeOutputMaterial')\\n    bsdf = nodes.new('ShaderNodeBsdfPrincipled')\\n    wave = nodes.new('ShaderNodeTexWave')\\n    wave.inputs['Scale'].default_value = 5.0\\n    mat.node_tree.links.new(wave.outputs['Color'], bsdf.inputs['Base Color'])\\n    mat.node_tree.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])\\n    obj.data.materials.append(mat)\\n    print('MAT_APPLIED:' + mat.name)"}

User: list my staged assets
TOOL: list_assets
INPUT: {}

User: what brushes do I have?
TOOL: list_brushes
INPUT: {}

User: save this as a brush called gravinium_reactor
TOOL: save_as_brush
INPUT: {"name": "gravinium_reactor", "category": "sci_fi", "display": "Gravinium Reactor"}

User: save MyCoil as a brush called my_coil
TOOL: save_as_brush
INPUT: {"name": "my_coil", "object": "MyCoil", "category": "sci_fi", "display": "My Coil"}

User: make a brush out of the Campfire collection
TOOL: save_as_brush
INPUT: {"name": "campfire", "collection": "Campfire", "display": "Campfire"}

User: use the gravinium coil brush
TOOL: use_brush
INPUT: {"name": "gravinium_coil", "x": 0, "y": 0, "z": 0}

User: place a PCB Part A at position 2 1 0
TOOL: use_brush
INPUT: {"name": "electronic_part_pcb_a", "x": 2, "y": 1, "z": 0}

User: make a tall muscular man
TOOL: make_human
INPUT: {"gender": 1.0, "muscle": 0.85, "height": 0.9}

User: create a young woman and rig her
TOOL: make_human
INPUT: {"gender": 0.0, "age": 0.3, "rig": true}

User: make an old man in a suit with short hair and blue eyes
TOOL: make_human
INPUT: {"gender": 1.0, "age": 0.85, "hair": "short01", "clothes": "male_casualsuit01", "eyeColor": "blue"}

User: make a man I can animate, then make him do the low crawl
TOOL: make_human
INPUT: {"gender": 1.0, "rig": "mixamo", "name": "Crawler"}
TOOL: animate_human
INPUT: {"fbx": "Low Crawl.fbx", "character": "Crawler"}

User: import it cleaned
TOOL: import_asset
INPUT: {"name": "phoenix_a_dog_0_2026-06-24T12-00.glb", "cleanup": true}

After TOOL_RESULT: 1-2 sentences on what it shows. If it is an error, say what failed in one sentence.`;
}

// Startup snapshot, kept so existing importers of SYSTEM_PROMPT keep working. Anything that
// needs the CURRENT categories must call buildSystemPrompt() instead.
const SYSTEM_PROMPT = buildSystemPrompt();

// ─── Session storage ──────────────────────────────────────────────────────────

function ensureSessionDir() {
  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
}

function loadHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch { return []; }
}

function saveHistory(history, keep) {
  ensureSessionDir();   // fresh clone has no session/ dir yet — create before first write
  const n = (Number.isInteger(keep) && keep > 0) ? Math.max(HISTORY_KEEP, keep) : HISTORY_KEEP;
  // atomic (round 5): a temp file in the same folder, then a rename over the target - a disk error mid-write can never leave history.json empty or half written
  const tmp = HISTORY_FILE + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, JSON.stringify(history.slice(-n), null, 2));
    fs.renameSync(tmp, HISTORY_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* never created */ }
    throw e;
  }
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { staged: [], lastCompletedTask: null, currentScene: 'untitled' }; }
}

function saveState(state) {
  ensureSessionDir();   // fresh clone has no session/ dir yet — create before first write
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

const LIBRARY_LABELS_FILE = path.join(__dirname, 'library-labels.json');
function loadLibraryLabels() {
  try { const o = JSON.parse(fs.readFileSync(process.env.PHOENIX_LIBRARY_LABELS_FILE || LIBRARY_LABELS_FILE, 'utf8')); if (!o.assets) o.assets = {}; return o; }
  catch { return { assets: {} }; }
}
function saveLibraryLabels(obj) {
  try { fs.writeFileSync(process.env.PHOENIX_LIBRARY_LABELS_FILE || LIBRARY_LABELS_FILE, JSON.stringify(obj, null, 2)); } catch (_) {}
}

// ─── Scene cache (separate file) ────────────────────────────────────────────
// The LIVE Blender scene contents live in their OWN file, written ONLY by the
// scene-sync poller (and the manual `refresh`). Keeping it out of state.json
// avoids a clobber race: the long-running server caches state.json in memory at
// startup and re-saves it per turn, which would otherwise overwrite the poller.
// read_state reads this fresh from disk every call, so it always reflects the
// latest poll regardless of any in-memory state the server is holding.
const SCENE_FILE = path.join(__dirname, 'session', 'scene.json');

function loadSceneCache() {
  try {
    const s = JSON.parse(fs.readFileSync(SCENE_FILE, 'utf8'));
    return { sceneObjects: Array.isArray(s.sceneObjects) ? s.sceneObjects : [], sceneUpdatedAt: s.sceneUpdatedAt || null };
  } catch { return { sceneObjects: [], sceneUpdatedAt: null }; }
}

function saveSceneCache(cache) {
  fs.mkdirSync(path.dirname(SCENE_FILE), { recursive: true });
  fs.writeFileSync(SCENE_FILE, JSON.stringify({
    sceneObjects:   Array.isArray(cache.sceneObjects) ? cache.sceneObjects : [],
    sceneUpdatedAt: cache.sceneUpdatedAt || new Date().toISOString(),
  }, null, 2));
}

// ─── Blender IPC ─────────────────────────────────────────────────────────────

// File-based transport — see blender-ipc.js. (Was a 9876 socket; sockets fail
// cross-process on Windows + Blender 5.1 / Python 3.13. WinError 10035.)
function callBlender(code, opts) {
  return blenderIpc.callBlender(code, opts);
}

// ─── Tool implementations ─────────────────────────────────────────────────────

let STAGING_BASE = process.env.PHOENIX_STAGING_DIR || path.join(__dirname, 'staging');
function _setStagingBase(p) { STAGING_BASE = p || path.join(__dirname, 'staging'); }   // test seam (M9): staging writes of the remesh tests go to a temp dir

// ─── Conductor advance result → status string ─────────────────────────────────
// Factual, no "ASK the user" wording. Called by toolGenerateImage / toolImageTo3d.

function describeAdvance(adv) {
  if (adv.error)   return `ERROR: ${adv.error}`;
  if (adv.stopped) {
    if (adv.awaiting === 'prompt') return 'Prompt generated — shown in the Prompt tab. (gate: prompt) Edit it if you like, then approve to generate the image.';
    if (adv.awaiting === 'image') return 'Image generated — shown in the Image tab. (gate: image) Next step is up to the user: make 3D, or regenerate.';
    if (adv.awaiting === 'mesh')  return '3D mesh generated and staged — shown in the Mesh tab. (gate: mesh) Next step is up to the user: import (raw or cleaned), or regenerate.';
  }
  if (adv.done) return 'Pipeline complete — the asset was imported into the Blender scene.';
  return 'Pipeline stopped (state unknown).';
}

// Live list of staged GLB FILES on disk (staging/) — single source of truth for "staged".
function listStagedFiles(opts) {
  const strict = !!(opts && opts.strict);   // destructive callers (cache cleanup): a real read error throws instead of looking like "nothing staged"
  // Walk the STAGING FOLDER, not just the palette's category list. Filing by palette meant a
  // category removed from the palette took its staged GLBs out of sight with it — still on
  // disk, invisible to list_assets / read_state / import. Deleting such a category is refused
  // now (server.js POST /palette), but anything orphaned BEFORE that guard existed has to stay
  // findable, so unknown folders are listed too and flagged.
  const categories = Object.keys(palette.loadPalette().categories);
  let dirs = [];
  try {
    dirs = fs.readdirSync(STAGING_BASE, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => d.name);
  } catch (e) { if (strict && e && e.code !== 'ENOENT') throw e; dirs = []; }
  for (const cat of categories) if (!dirs.includes(cat)) dirs.push(cat);

  const found = [];
  for (const cat of dirs.sort()) {
    const dir = path.join(STAGING_BASE, cat);
    let files;
    try {
      // readdir statt existsSync-dann-lesen: eine DATEI mit Kategorienamen wirft ENOTDIR,
      // ein Virenscanner EPERM — und das riss bisher read_state und list_assets komplett um.
      // .GLB case-insensitiv, damit dieselbe Datei zaehlt wie in der Palette-Wache (server.js).
      files = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.glb'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    } catch (e) { if (strict && e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; continue; }
    for (const f of files) {
      found.push({ name: f, category: cat, path: path.join(dir, f), orphaned: !categories.includes(cat) });
    }
  }
  return found;
}

function listBrushesData() {
  const REG = path.join(process.env.PHOENIX_BRUSHES_DIR || path.join(__dirname, 'brushes'), 'registry.json');
  try {
    const reg = JSON.parse(fs.readFileSync(REG, 'utf8'));
    const brushes = reg.brushes || {};
    return Object.entries(brushes).map(([slug, b]) => ({
      slug, display: b.display || slug, type: b.type || 'phoenix', category: b.category || null,
    })).sort((a, b) => a.display.localeCompare(b.display, undefined, { numeric: true, sensitivity: 'base' }));
  } catch { return []; }
}

function listMaterialsData(opts) {
  const strict = !!(opts && opts.strict);   // strict (cache cleanup): a read error other than "not there" throws instead of an empty list
  const BR_DIR  = process.env.PHOENIX_BRUSHES_DIR || path.join(__dirname, 'brushes');   // v1.10.2: read at call time (suites point it at a temp dir)
  const PY      = path.join(BR_DIR, 'phoenix_brushes.py');
  const PAL_DIR = path.join(BR_DIR, 'palette_materials');
  const out = [];

  // Solid presets: _PHOENIX_PALETTE lambdas. Scoped to the dict body so the
  // docstring's "M_YourMat" example can never be matched as a real entry.
  try {
    const src   = fs.readFileSync(PY, 'utf8');
    const open  = src.indexOf('_PHOENIX_PALETTE = {');
    const close = open >= 0 ? src.indexOf('\n}', open) : -1;
    const body  = (open >= 0 && close >= 0) ? src.slice(open, close) : '';
    const re = /"([^"]+)"\s*:\s*lambda[^:]*:\s*(_make_\w+\(([^\n]*))/g;
    // r4: the preview key covers the WHOLE entry text and the helper functions the entries call (_make_pbr, _make_emission: everything BEFORE the dict).
    // r4b: NOT the brush add_* functions save_brush.js appends after the dict — a brush save must not re-render every preset preview.
    const helper = (open >= 0 && close >= 0) ? crypto.createHash('sha1').update(src.slice(0, open)).digest('hex').slice(0, 16) : null;
    const ms = [];
    let m;
    while ((m = re.exec(body)) !== null) ms.push({ name: m[1], start: m.index + m[0].indexOf(m[2]), at: m.index });
    for (let i = 0; i < ms.length; i++) {
      const end = i + 1 < ms.length ? ms[i + 1].at : body.length;
      const def = body.slice(ms[i].start, end).trim();
      const tuple = def.slice(def.indexOf('(') + 1).match(/\(([^)]*)\)/);
      let color = null;
      if (tuple) {
        const nums = tuple[1].split(',').map(s => parseFloat(s.trim())).filter(n => Number.isFinite(n));
        if (nums.length >= 3) color = [nums[0], nums[1], nums[2]];
      }
      const e = { name: ms[i].name, color, kind: 'preset', def };
      if (helper) e.helper = helper;
      out.push(e);
    }
  } catch (e) { if (strict && !(e && e.code === 'ENOENT')) throw e; }

  // Procedural materials live as per-material .blend files, not as dict entries.
  try {
    for (const f of fs.readdirSync(PAL_DIR)) {
      if (f.endsWith('.blend')) out.push({ name: f.slice(0, -6), color: null, kind: 'blend' });
    }
  } catch (e) { if (strict && !(e && e.code === 'ENOENT')) throw e; }

  return out;
}

async function toolListAssets(_input, _state, _cfg) {
  const found = listStagedFiles();
  if (!found.length) return 'No staged files on disk. Generate a prop first.';
  return found.map(a => `${a.category}/${a.name}` +
    (a.orphaned ? '   ⚠ its category is no longer in the palette — still importable, but it will not appear under any category' : '')
  ).join('\n');
}

async function toolReadState(_input, state, _cfg) {
  const scene = loadSceneCache(); // fresh from disk — reflects the latest scene-sync poll
  return JSON.stringify({
    currentScene:   state.currentScene,
    sceneObjects:   scene.sceneObjects,   // Blender scene contents as of the last sync (see read_state)
    sceneUpdatedAt: scene.sceneUpdatedAt, // when the scene cache was last refreshed (null = never / poller off)
    stagedFiles:    listStagedFiles().map(a => `${a.category}/${a.name}`), // GLB files on disk, ready to import
    lastCompletedTask: state.lastCompletedTask, // historical: the last generation that FINISHED this session — context only, NEVER a command to re-run
  }, null, 2);
}

async function toolReadPalette(_input, _state, _cfg) {
  // v1.10 ADV: hint/style per category + the effective params of the ACTIVE image + mesh workflows (value, overridden) - the numbers the
  // palette used to carry are workflow parameters now.
  const cats = palette.loadPalette().categories;
  const pv = wfParams.paletteView(_cfg || {});
  const out = {};
  for (const [k, c] of Object.entries(cats)) out[k] = { hint: c.hint, style: c.style, builtin: !!c.builtin, params: pv.params[k] || {} };
  return JSON.stringify({ categories: out, paramSource: pv.paramSource });
}

async function toolUnrealRun(input, _state, cfg) {
  const code = input.code;
  if (!code) return 'ERROR: no code provided';
  try {
    // Anders als bei Blender wird cfg DURCHGEREICHT: die Bruecke findet die Engine ueber
    // apps.unrealEngine (oder faellt auf den neuesten UE_* zurueck) und braucht sie, um
    // Epics eigenen remote_execution-Client zu laden.
    const r = await unrealIpc.callUnreal(code, { cfg, timeoutMs: 120000 });
    if (r.status !== 'ok') {
      // Die Bruecke liefert bei "kein Editor gefunden" bereits eine Diagnose, die ALLE vier
      // Ursachen nennt (Editor zu / Plugin aus / Remote Execution aus / Multicast blockiert).
      // Deshalb wird sie durchgereicht statt zu einem generischen Satz eingedampft.
      return `UNREAL_ERROR: ${r.message || r.stderr || JSON.stringify(r)}`;
    }
    const out = String(r.stdout || '').trim();
    if (!out) return 'OK (script ran, no print output)';
    if (out.includes('Traceback') || out.includes('SyntaxError')) return `PYTHON_ERROR:\n${out}`;
    return out;
  } catch (e) {
    return 'UNREAL_ERROR: ' + e.message;
  }
}

// Carry a brush from the library into Unreal in one call. The heavy lifting (GLB cache, scene
// import, material verification) lives in brush-to-unreal.js — this is only the tool seam.
async function toolBrushToUnreal(input, _state, cfg, opts) {
  const name = input && input.name;
  if (!name) return 'ERROR: name required';
  try {
    const r = await brushToUnreal({
      name,
      unrealPath:    input.unreal_path,
      refresh:       !!input.refresh,
      keepInBlender: !!input.keep_in_blender,
      beforeBlender: opts && opts.checkpointHook,   // sweep 1c: checkpoint only where Blender is really used (not on a pure cache hit)
      cfg,
    });
    const lines = r.steps.map(s => '  ' + s);
    // The material parameter counts are reported, not hidden: a brush arriving with zero of them
    // renders black, and that is the one defect this route has actually produced.
    if (r.materials && r.materials.length) {
      lines.push('  materials: ' + r.materials.map(m => `${m.name} (${m.params})`).join(', '));
    }
    return `Brush "${r.slug}" is in Unreal at ${r.destPath}\n` + lines.join('\n');
  } catch (e) {
    return 'BRUSH_TO_UNREAL_ERROR: ' + (e.message || String(e));
  }
}

// The other direction: pull an Unreal asset back into Blender. Mirror of toolBrushToUnreal, and
// the heavy lifting is in unreal-to-blender.js — this is only the tool seam.
async function toolUnrealToBlender(input, _state, cfg, opts) {
  const asset = input && input.asset;
  if (!asset) return 'ERROR: asset required, e.g. "/Game/MHExport/spudermin_Body"';
  try {
    const r = await unrealToBlender({
      asset,
      refresh:    !!input.refresh,
      exportOnly: !!input.export_only,
      beforeBlender: opts && opts.checkpointHook,
      cfg,
    });
    const lines = r.steps.map(s => '  ' + s);
    // What ARRIVED, not what was requested. A bone/vertex-group count is the difference between
    // "a mesh came over" and "a rigged character came over", and only the second one is usable.
    if (r.blender) {
      for (const o of r.blender.objects) {
        lines.push(o.type === 'ARMATURE'
          ? `  armature ${o.name}: ${o.bones} bones, root ${o.roots.join('/') || '(none)'}`
          : `  ${o.type.toLowerCase()} ${o.name}: ${o.verts} verts, ${o.vertexGroups} vertex groups, ` +
            `modifiers [${o.modifiers.join(', ')}]`);
      }
    }
    return `${r.asset} -> ${r.blender ? 'Blender' : r.glb}\n` + lines.join('\n');
  } catch (e) {
    return 'UNREAL_TO_BLENDER_ERROR: ' + (e.message || String(e));
  }
}

// Unreal asset -> Blender -> brush library, in one call. Closes the round trip: brush_to_unreal
// sends geometry out, this turns something that only existed in Unreal into a placeable brush.
async function toolUnrealToBrush(input, _state, cfg, opts) {
  const asset = input && input.asset;
  if (!asset) return 'ERROR: asset required, e.g. "/Game/Props/SM_Crate"';
  try {
    const r = await unrealToBrush({
      asset,
      name:          input.name,
      category:      input.category,
      display:       input.display,
      force:         !!input.force,
      refresh:       !!input.refresh,
      keepInBlender: !!input.keep_in_blender,
      beforeBlender: opts && opts.checkpointHook,
      cfg,
    });
    require('./brush-previews').kick('save');
    return `Brush "${r.slug}" saved from ${r.asset}\n` + r.steps.map(s => '  ' + s).join('\n') +
           `\n  Say "use brush ${r.slug}" to place it.`;
  } catch (e) {
    return 'UNREAL_TO_BRUSH_ERROR: ' + (e.message || String(e));
  }
}

// A rigged character from the Human tab into Unreal as a SkeletalMesh. Separate from
// brush_to_unreal because a brush is meshes only — this one has to carry the armature.
async function toolCharacterToUnreal(input, _state, cfg) {
  try {
    const r = await characterToUnreal({
      rig:           input && input.rig,
      name:          input && input.name,
      unrealPath:    input && input.unreal_path,
      withAnimation: !!(input && input.with_animation),
      refresh:       !!(input && input.refresh),
      cfg,
    });
    const lines = r.steps.map(s => '  ' + s);
    // The skeleton is named, not hidden: N characters with N skeletons means no shared clip
    // library, and that is a decision the operator has to be able to see coming.
    if (r.skelMesh.length) lines.push('  skeletal meshes: ' + r.skelMesh.length);
    return `Character is in Unreal at ${r.destPath}\n` + lines.join('\n');
  } catch (e) {
    return 'CHARACTER_TO_UNREAL_ERROR: ' + (e.message || String(e));
  }
}

// Build (or reuse) a brush's cached GLB so the mesh viewer can show it. A brush is Python plus a
// .blend and therefore has no preview of its own — the cache the Unreal bridge already produces is
// exactly the missing artefact, so this reuses it rather than inventing a second thumbnail path.
// On-demand by the user's choice (2026-07-31): the first click on a brush costs one Blender export,
// every later one is instant.
async function toolBrushPreview(input, _state, cfg, opts) {
  const name = input && input.name;
  if (!name) return 'ERROR: name required';
  try {
    const r = await ensureBrushGlb({ name, cfg, beforeBlender: opts && opts.checkpointHook });
    return `PREVIEW_READY ${path.relative(__dirname, r.glb).replace(/\\/g, '/')} — ` +
           `${r.cached ? 'from cache' : 'exported from Blender'} (${r.bytes} bytes)` + (r.notes || []).map(n => '\n' + n).join('');
  } catch (e) {
    return 'BRUSH_PREVIEW_ERROR: ' + (e.message || String(e)) +
           (/not responding|not answering|IPC/i.test(e.message || '')
             ? '\nThe first preview of a brush needs Blender open with the Phoenix IPC addon; ' +
               'after that it is served from the cache.'
             : '');
  }
}

// Render the Unreal level to a PNG so it can actually be LOOKED at. Default route is the
// in-level camera, which does not care whether the Unreal window has focus — see unreal-vision.js
// for why the viewport route is not the default.
async function toolInspectUnreal(input, _state, cfg) {
  try {
    // The Settings values are the DEFAULT, an explicit argument wins. Without this the switches in
    // the gates panel would be decoration — set but never consulted.
    const prefs = (cfg && cfg.unreal) || {};

    // ...with ONE exception: "off" is not a default, it is a refusal, and it beats the argument.
    // A switch the caller can talk its way past is not a switch. The message says plainly that the
    // level was not looked at, so the turn cannot quietly continue as if it had been.
    if (prefs.visionMode === 'off') {
      return 'UNREAL_VISION_OFF: Unreal vision is switched off in Settings, so the level was NOT ' +
             'rendered and NOT looked at. Do not describe or judge how anything in Unreal looks. ' +
             'Say that vision is off and let the user turn it on (gates panel → Unreal vision) if ' +
             'they want a visual check.';
    }

    const noVision = visionGuard(cfg);
    if (noVision) return 'INSPECT_UNREAL_ERROR: ' + noVision + '\nNothing was looked at. Do not describe the level.';
    const r = await unrealVision.captureUnreal({
      cfg,
      mode:   (input && input.mode)   || prefs.visionMode,
      focus:  input && input.focus,
      width:  (input && input.width)  || prefs.visionWidth,
      height: (input && input.height) || prefs.visionHeight,
    });

    // 🔴 THE RENDER IS NOT THE ANSWER. Returning a file path here let the orchestrator answer
    // "what do you see in the level?" with an invented description — it reported a character
    // standing in a scene that holds a capacitor and a tree trunk (live, 2026-07-31). A path is
    // not evidence; somebody has to LOOK. So the image goes through the vision seat, exactly like
    // inspect_render does for Blender, and what comes back is a VERDICT.
    // The judge is the vision seat, not the orchestrator — askVisionSeat resolves it from cfg.

    // Hand the judge the level's actual contents. Without it, it can only describe shapes — it
    // called an oak trunk "a canopy/shelter structure" and a capacitor "a translucent canister"
    // (live, 2026-07-31). Phoenix knows the names, so withholding them was throwing away
    // information we already had.
    let inventory = '';
    try {
      const actors = await unrealVision.levelInventory(cfg);
      if (actors.length) {
        inventory =
          '\n\nFor reference, Unreal reports these actors in the level (indentation = parenting):\n' +
          actors.map(a => '  '.repeat((a.depth || 0) + 1) + a.label + '  [' + a.cls + ']').join('\n') +
          '\n\nUse these NAMES when you describe what you see. ⚠️ This list is what the level ' +
          'CONTAINS, not what is in frame — the camera may not show all of it. State which of ' +
          'these you can actually see and which you cannot. Never claim to see something merely ' +
          'because it appears in this list.';
      }
    } catch (_) { /* inventory is a bonus; a render without it still beats no render */ }

    const question = ((input && typeof input.question === 'string' && input.question.trim())
      ? input.question.trim()
      : 'Describe what is actually visible in this Unreal Engine level render: which objects are ' +
        'present, roughly where they sit, and whether anything looks broken, black, untextured or ' +
        'misplaced. Only describe what you can SEE. If the image is empty or shows nothing but ' +
        'ground and sky, say exactly that.') + inventory;

    const verdict = await renderCheck.askVisionSeat(cfg, r.file, question, { claudeCli });

    const caveat = r.mode === 'camera'
      ? '\n\n(camera route — no viewport post-processing, so emissive materials do not glow here; ' +
        'judge placement and materials from this, not final looks)'
      : '\n\n(viewport route — full post-processing)';
    return verdict + '\n\n→ ' + r.file + caveat;
  } catch (e) {
    return 'INSPECT_UNREAL_ERROR: ' + (e.message || String(e)) +
           '\nNothing was looked at. Do not describe the level.';
  }
}

// Shared by the real tool and the M2.1 benchmark (which passes its own isolated callBlender):
// identical result formatting, so a benchmark turn sees exactly what a live turn would.
async function blenderRunWith(input, call, opts) {
  const code = input.code;
  if (!code) return 'ERROR: no code provided';
  try {
    const result = await call(code, opts);
    // Blender MCP returns print() output in result.stdout (not result.output)
    const out = (result.stdout || result.output || '').trim();
    if (result.status === 'error') {
      return `BLENDER_ERROR: ${result.message || out || JSON.stringify(result)}`;
    }
    if (!out) return `OK (script ran, no print output) — raw: ${JSON.stringify(result)}`;
    if (out.includes('Traceback') || /\bError:/i.test(out) || out.includes('SyntaxError')) {
      return `PYTHON_ERROR:\n${out}`;
    }
    return out;
  } catch (e) {
    return `ERROR: ${e.message}`;
  }
}

async function toolBlenderRun(input, _state, _cfg) {
  return blenderRunWith(input, callBlender, { label: 'assistant: blender_run' });
}

async function toolImportAsset(input, state, cfg, opts) {
  const ctx = {
    stage:   'mesh',
    glb:     input.name || input.path || '',
    cleanup: input.cleanup,
  };
  // M5: runTurn already took the checkpoint for this tool call — runImportStage must not take a second one.
  if (opts && opts.checkpointed) ctx.checkpointed = true;

  const r = await pipeline.runImportStage(ctx, { cfg, turn: state && state.turnSeq });
  if (!r.ok) return `ERROR: ${r.error}`;
  return `Imported: ${r.artifact} — asset is now in the Blender scene.` + (r.quadsRestored ? ` — quads restored: ${r.quadsRestored.quads} quads, ${r.quadsRestored.tris} tris` : '') + (r.checkpointWarning ? '\n' + r.checkpointWarning : '');
}

async function toolGenerateProp(input, state, cfg) {
  const { description, category } = input;
  if (!description) return 'ERROR: Describe what you want to make first, then try again.';
  // One heavy GPU job at a time. generate_prop spawns the FULL headless pipeline (Flux + Trellis) as
  // a child that never registers in the jobs slot, so without this a chat prop could start while a
  // detached image/mesh/text→motion job is still generating on the one shared GPU → the measured OOM
  // (the prop's runFlux even frees the other instance first). The /chat door already blocks the
  // deferredInFlight case; this covers the detached-job case it doesn't. (Q3 follow-up, 2026-08-06)
  if (jobs.isRunning()) {
    const j = jobs.info();
    return `BUSY: a generation job is already running (#${j ? j.id : '?'}${j && j.label ? ': ' + j.label : ''}). Only one heavy GPU job runs at a time — wait for it to finish, then ask for the prop again.`;
  }
  // One-shot bypasses the approval gates by construction (spawns --headless) — a gate the
  // orchestrator can route around is no gate, so hard-reject and steer to the staged path.
  const _g = (cfg && cfg.gates) || {};
  if (_g.prompt === true || _g.image === true || _g.mesh === true) {
    return 'REJECTED: approval gates are enabled in Settings, and generate_prop would skip them. Call generate_image instead — the pipeline pauses at each enabled gate.';
  }
  const cat = category || 'item';

  dbg.event('progress', { label: 'generate_prop', description, category: cat });

  // Run the full headless pipeline through the pipeline cancel wrapper (spawnPhoenixStage): it
  // registers the child so POST /stop can reach it, captures PHX_COMFY_PROMPT, and on timeout
  // cancels the ComfyUI job on the rig. A bare spawn here (the old code) left the GPU computing for
  // up to 20 min on a killed prop and made /stop report "nothing running".
  // 45 min: this one process runs the FULL pipeline (image poll ≤10 min + mesh poll ≤30 min, both in
  // phoenix.js). The old 15 min killed it before the mesh could finish — same class as the mesh-stage
  // timeout mismatch (fixed 2026-08-02). Outer wall > sum of the inner polls it wraps.
  const res = await pipeline.spawnPhoenixStage(['--headless', description, '--cat', cat], 2700000);

  if (!res.ok) {
    const tail = (res.stderr || res.stdout || '').trim().slice(0, 500);
    const how = res.timedOut ? `timed out (ComfyUI cancel: ${res.comfyui})` : `exit ${res.code !== undefined ? res.code : '?'}`;
    return `Pipeline failed (${how}):\n${tail}`;
  }

  // Record only on SUCCESS. This used to be set at the top of the function, so a FAILED prop still
  // looked "completed" in read_state — exactly what let the orchestrator re-run a dead task. Structured
  // + timestamped so it reads as history, not as a command (fixed 2026-08-02).
  state.lastCompletedTask = { tool: 'generate_prop', description, at: new Date().toISOString() };
  const m = res.stdout.match(/RESULT_GLB:\s*(.+)/);
  if (m) {
    const glbPath = m[1].trim();
    const name = path.basename(glbPath);
    if (!state.staged) state.staged = [];
    if (!state.staged.includes(name)) state.staged.push(name);
    return `Generated and staged: ${name}. The asset is on disk in the staging folder and is not yet in the Blender scene — use import_asset with {"name": "${name}"} to import it when ready.`;
  }
  return res.stdout.trim() || 'Pipeline completed (no GLB path in output)';
}

async function toolGenerateImage(input, state, cfg, opts = {}) {
  let { description } = input;
  const { category } = input;
  const hasLiteral = !!(input.prompt && String(input.prompt).trim());
  const gates = (cfg && cfg.gates) || {};

  // ── PROMPT GATE (live): run the metaprompt only, surface it, stop before FLUX ──
  // Fires only when the prompt gate is ON and the caller did NOT pass a literal prompt.
  // A literal prompt (the Approve/Edit path) skips the metaprompter and goes straight to image.
  // This path is ALWAYS synchronous — it's fast and stops before FLUX.
  if (gates.prompt === true && !hasLiteral) {
    if (!description) return 'ERROR: Describe what you want to make first, then try again.';
    const pctx = { stage: 'prompt', desc: description, cat: category || undefined };
    dbg.event('progress', { label: 'generate_prompt', description, category: category || 'auto' });

    const pr = await pipeline.runPromptStage(pctx);
    if (!pr.ok) return `ERROR: ${pr.error}`;

    pctx.stage     = 'prompt';
    pctx.promptPos = pr.artifact;
    pctx.promptNeg = pr.promptNeg;
    pctx.cat       = pr.category || pctx.cat;

    // Remember for the approve / regenerate round-trip
    state.lastImageDesc     = description;
    state.lastImageCategory = pr.category || category || null;
    state.lastCompletedTask = { tool: 'generate_prompt', description, at: new Date().toISOString() };

    const adv = await pipeline.advance(pctx, cfg); // gates.prompt===true → stops awaiting 'prompt'
    return describeAdvance(adv);
  }

  // ── Image path (literal prompt, or prompt gate off) ──
  if (!description && !hasLiteral) return 'ERROR: Describe what you want to make first, then try again.';
  // S1 (v1.10.2 sweep s2): a literal prompt with no description (fresh install) would reach phoenix.js with an empty --desc.
  // Derive a one-line description (<= 60 chars, word boundary) from the label / prompt. An existing description is never changed (F8).
  if (!(typeof description === 'string' && description.trim()) && hasLiteral) {
    const srcText = (typeof input.label === 'string' && input.label.trim()) ? input.label : String(input.prompt);
    let d = srcText.replace(/\s+/g, ' ').trim();
    if (d.length > 60) { const cut = d.lastIndexOf(' ', 60); d = (cut > 0 ? d.slice(0, cut) : d.slice(0, 60)).trim(); }
    description = d;
  }

  const ctx = {
    stage:     'prompt',
    desc:      description,
    cat:       category || undefined,
    promptPos: input.prompt   || undefined,
    promptNeg: input.negative || undefined,
  };

  dbg.event('progress', { label: 'generate_image', description, category: category || 'auto' });

  // ── Pre-gen guard: check for missing models before starting ──────────────────
  try {
    const _wfEntry = workflows.getActive('image', cfg);
    let _wfObj = null;
    try { _wfObj = JSON.parse(fs.readFileSync(workflows.resolveWorkflowFile(_wfEntry), 'utf8')); } catch { /* file unreadable — skip */ }
    if (_wfObj) {
      const _base = (cfg.endpoints && cfg.endpoints.comfyui) || 'http://localhost:8188';
      const _oiRes = await fetch(_base + '/object_info', { signal: AbortSignal.timeout(8000) });
      if (_oiRes.ok) {
        const _objectInfo = await _oiRes.json();
        const _missing = workflows.missingModelsForWorkflow(_wfObj, _objectInfo);
        if (_missing.length > 0) {
          const _label = _wfEntry.label || _wfEntry.id;
          return `⚠️ Can't generate yet — ComfyUI is missing these models for workflow "${_label}": ${_missing.join(', ')}. Install them in ComfyUI's models folder, or pick another workflow in the Workflows tab.`;
        }
      }
    }
  } catch { /* ComfyUI unreachable or guard error — skip, let normal path run */ }

  // ── Background path (server / web UI) ────────────────────────────────────────
  if (opts.background) {
    // F8 (v1.10.2): the job label + start message name the typed prompt when the caller sends `label` (Approve);
    // ctx.desc / category / file names stay on `description`.
    const shown = (typeof input.label === 'string' && input.label.trim())
      ? (() => { const l = input.label.trim().replace(/\s*[\r\n]+\s*/g, ' '); return l.length > 80 ? l.slice(0, 80) + '…' : l; })()
      : description;
    const result = jobs.start({ kind: 'image', label: shown || 'image', tool: 'generate_image' }, async (id) => {
      const r = await pipeline.runImageStage(ctx);
      if (!r.ok) throw new Error(r.error);

      // Map result into ctx and state
      ctx.stage = 'image';
      ctx.image = r.artifact;
      ctx.cat   = r.category || ctx.cat;

      state.lastImage         = r.artifact;
      state.lastImageCategory = r.category || category || null;
      state.lastImageDesc     = description;
      state.lastCompletedTask = { tool: 'generate_image', description, at: new Date().toISOString() };

      // Mesh-locked cfg: background job must never auto-import (no Blender IPC during detached run)
      const bgCfg = Object.assign({}, cfg, { gates: Object.assign({}, cfg.gates, { mesh: true }) });
      const adv = await pipeline.advance(ctx, bgCfg);

      // Map any new artifacts produced by auto-advance to state
      if (ctx.glb) {
        if (!state.staged) state.staged = [];
        const glbName = path.basename(ctx.glb);
        if (!state.staged.includes(glbName)) state.staged.push(glbName);
      }

      saveState(state);

      // Phase C: if mesh gate is OFF and we have a staged mesh, do the import under the shared lock
      const meshGateOff = !(cfg.gates && cfg.gates.mesh === true);
      let status;
      if (meshGateOff && ctx.glb) {
        await lock.acquire('an import into Blender');
        try {
          const rs = opts && opts.runState && opts.runState.stopped;
          if (rs) {
            // The Auto run that started this job was stopped by the brake: leave the mesh staged (as with the mesh gate on).
            status = 'Mesh staged, not imported — the Auto run was stopped (' + rs.reason + ').';
          } else {
            const imp = await pipeline.runImportStage(ctx, { cfg, turn: state && state.turnSeq });   // single Blender-socket op, now serialized
            if (!imp.ok) throw new Error(imp.error);
            status = 'Generated image + mesh and imported "' + imp.artifact + '" into the scene.' + (imp.checkpointWarning ? '\n' + imp.checkpointWarning : '');
          }
        } finally {
          lock.release();
        }
        saveState(state);
      } else {
        status = describeAdvance(adv);
      }
      return status;
    });

    if (!result.started) return result.reason;
    return '🚀 Started background generation (job #' + result.id + ') for "' + shown + '". I will keep working — the image (and staged mesh) appear in their tabs when ready; you can send Blender commands meanwhile.';
  }

  // ── Synchronous path (CLI) ────────────────────────────────────────────────────
  const r = await pipeline.runImageStage(ctx);
  if (!r.ok) return `ERROR: ${r.error}`;

  // Map result into ctx and state
  ctx.stage = 'image';
  ctx.image = r.artifact;
  ctx.cat   = r.category || ctx.cat;

  state.lastImage         = r.artifact;
  state.lastImageCategory = r.category || category || null;
  state.lastImageDesc     = description;
  state.lastCompletedTask = { tool: 'generate_image', description, at: new Date().toISOString() };

  // Advance — checks gates.image; auto-runs mesh→import if gate is off
  const adv = await pipeline.advance(ctx, cfg);

  // Map any new artifacts produced by auto-advance to state
  if (ctx.glb) {
    if (!state.staged) state.staged = [];
    const glbName = path.basename(ctx.glb);
    if (!state.staged.includes(glbName)) state.staged.push(glbName);
  }

  return describeAdvance(adv);
}

async function toolImageTo3d(input, state, cfg, opts = {}) {
  // v1.10.2 C: engine 'meshy' is a paid cloud run. A tool call can only PROPOSE it — whatever else the input / opts say (confirmed, uiConfirmed, uiButton, ...).
  // The one function that sends is meshyImageTo3d(), reached only from POST /action after every server check (money rule: a gate in code, not in the prompt).
  const engine = (input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'engine')) ? input.engine : undefined;
  if (engine === 'meshy') {
    const est = require('./providers/meshy').estimateImageTo3d(input.options);
    if (!est.ok) return 'ERROR: ' + est.error + ' — nothing was sent.';
    return 'NEEDS_CONFIRM: a Meshy run spends credits and needs your confirm in Phoenix — open Create ▸ Mesh ▸ Meshy (or the Library image\'s "Meshy → 3D"). Estimate: ' + est.line + '. Nothing was sent.';
  }
  if (engine !== undefined && engine !== null && engine !== 'trellis') return 'ERROR: unknown engine';
  const image       = input.image || state.lastImage;
  const description = input.description || state.lastImageDesc || 'asset';
  const category    = input.category || state.lastImageCategory;

  if (!image) return 'ERROR: no image to convert. Generate an image first with generate_image.';

  const _tf = parseInt(input.target_face_num, 10);
  const faces = (Number.isFinite(_tf) && _tf > 0) ? _tf : undefined;

  const ctx = {
    stage: 'image',
    image,
    desc:  description,
    cat:   category || undefined,
    faces,
  };

  dbg.event('progress', { label: 'image_to_3d', image, description, category: category || 'auto' });

  // ── Pre-gen guard: check for missing models before starting ──────────────────
  try {
    const _wfEntry = workflows.getActive('mesh', cfg);
    let _wfObj = null;
    try { _wfObj = JSON.parse(fs.readFileSync(workflows.resolveWorkflowFile(_wfEntry), 'utf8')); } catch { /* file unreadable — skip */ }
    if (_wfObj) {
      const _base = (cfg.endpoints && cfg.endpoints.comfyui) || 'http://localhost:8188';
      const _oiRes = await fetch(_base + '/object_info', { signal: AbortSignal.timeout(8000) });
      if (_oiRes.ok) {
        const _objectInfo = await _oiRes.json();
        const _missing = workflows.missingModelsForWorkflow(_wfObj, _objectInfo);
        if (_missing.length > 0) {
          const _label = _wfEntry.label || _wfEntry.id;
          return `⚠️ Can't generate yet — ComfyUI is missing these models for workflow "${_label}": ${_missing.join(', ')}. Install them in ComfyUI's models folder, or pick another workflow in the Workflows tab.`;
        }
      }
    }
  } catch { /* ComfyUI unreachable or guard error — skip, let normal path run */ }

  // ── Background path (server / web UI) ────────────────────────────────────────
  if (opts.background) {
    const result = jobs.start({ kind: 'mesh', label: description || 'mesh' }, async (id) => {
      const r = await pipeline.runMeshStage(ctx);
      if (!r.ok) throw new Error(r.error);

      ctx.stage = 'mesh';
      ctx.glb   = r.artifact;

      if (!state.staged) state.staged = [];
      const glbName = path.basename(ctx.glb);
      if (!state.staged.includes(glbName)) state.staged.push(glbName);

      // Mesh-locked cfg: stops pipeline before import (import is done below under the shared lock)
      const bgCfg = Object.assign({}, cfg, { gates: Object.assign({}, cfg.gates, { mesh: true }) });
      const adv = await pipeline.advance(ctx, bgCfg);

      saveState(state);

      // Phase C: if mesh gate is OFF, do the import under the shared lock
      const meshGateOff = !(cfg.gates && cfg.gates.mesh === true);
      let status;
      if (meshGateOff && ctx.glb) {
        await lock.acquire('an import into Blender');
        try {
          const rs = opts && opts.runState && opts.runState.stopped;
          if (rs) {
            // The Auto run that started this job was stopped by the brake: leave the mesh staged (as with the mesh gate on).
            status = 'Mesh staged, not imported — the Auto run was stopped (' + rs.reason + ').';
          } else {
            const imp = await pipeline.runImportStage(ctx, { cfg, turn: state && state.turnSeq });   // single Blender-socket op, now serialized
            if (!imp.ok) throw new Error(imp.error);
            status = 'Generated image + mesh and imported "' + imp.artifact + '" into the scene.' + (imp.checkpointWarning ? '\n' + imp.checkpointWarning : '');
          }
        } finally {
          lock.release();
        }
        saveState(state);
      } else {
        status = describeAdvance(adv);
      }
      return status;
    });

    if (!result.started) return result.reason;
    return '🚀 Started background generation (job #' + result.id + ') for "' + description + '". I will keep working — the image (and staged mesh) appear in their tabs when ready; you can send Blender commands meanwhile.';
  }

  // ── Synchronous path (CLI) ────────────────────────────────────────────────────
  const r = await pipeline.runMeshStage(ctx);
  if (!r.ok) return `ERROR: ${r.error}`;

  ctx.stage = 'mesh';
  ctx.glb   = r.artifact;

  if (!state.staged) state.staged = [];
  const glbName = path.basename(ctx.glb);
  if (!state.staged.includes(glbName)) state.staged.push(glbName);

  // M6.1: the MCP route already took the M5 checkpoint for this call (forceCheckpoint) — the import must not take a second one.
  if (opts && opts.checkpointed) ctx.checkpointed = true;

  // Advance — checks gates.mesh; auto-runs import if gate is off
  const adv = await pipeline.advance(ctx, cfg);

  return describeAdvance(adv);
}

const BRUSHES_REGISTRY = path.join(process.env.PHOENIX_BRUSHES_DIR || path.join(__dirname, 'brushes'), 'registry.json');

// registry.json used to record the absolute path of the machine that saved the brush, which
// resolves to nothing anywhere else. save_brush.js now writes paths relative to brushes/lib;
// older absolute entries are still resolved here so existing registries keep working.
function resolveBrushLib(lib) {
  if (!lib) return null;
  const libDir = path.join(process.env.PHOENIX_BRUSHES_DIR || path.join(__dirname, 'brushes'), 'lib');
  const m = String(lib).replace(/\\/g, '/').match(/(?:^|\/)brushes\/lib\/(.+)$/);
  return path.join(libDir, m ? m[1] : String(lib).replace(/\\/g, '/'));
}

async function toolListBrushes(input, _state, _cfg) {
  if (!fs.existsSync(BRUSHES_REGISTRY)) return 'No brush registry found. Save a brush first.';
  const registry = JSON.parse(fs.readFileSync(BRUSHES_REGISTRY, 'utf8'));
  const brushes  = registry.brushes || {};
  if (!Object.keys(brushes).length) return 'No brushes registered yet.';

  const { category, search } = input || {};
  const term = search ? search.toLowerCase() : null;

  const sciFi = [], phoenix = [];
  for (const [slug, b] of Object.entries(brushes)) {
    if (category) {
      if (b.type === 'sci_fi'   && category !== 'sci_fi')    continue;
      if (b.type === 'phoenix'  && b.category !== category)  continue;
    }
    if (term && !slug.includes(term) && !(b.display || '').toLowerCase().includes(term)) continue;

    if (b.type === 'phoenix') phoenix.push(`  ${slug} — ${b.display} [${b.category || 'item'}]`);
    else                      sciFi.push(`  ${slug} — ${b.display}`);
  }

  const parts = [];
  if (sciFi.length)   parts.push(`SCI-FI BRUSHES (${sciFi.length}):\n${sciFi.join('\n')}`);
  if (phoenix.length) parts.push(`PHOENIX BRUSHES (${phoenix.length}):\n${phoenix.join('\n')}`);
  if (!parts.length)  return 'No brushes match that filter.';
  return parts.join('\n\n');
}

async function toolSaveAsBrush(input, _state, _cfg) {
  const { name, object, collection, category, display, overwrite } = input;
  if (!name) return 'ERROR: name required';

  const argv = ['--name', name];
  if (collection) argv.push('--collection', collection);
  if (object)   argv.push('--object',   object);
  if (category) argv.push('--category', category);
  if (display)  argv.push('--display',  display);
  // Only on explicit intent: without it a colliding name is REFUSED rather than
  // silently overwriting an existing brush (see save_brush.js collision guard).
  if (overwrite === true) argv.push('--force');

  const r = await spawnNode(path.join(__dirname, 'save_brush.js'), argv, {
    // Longer than the 90 s the child allows its own Blender call: if the OUTER timeout fires
    // first, the child is killed between writing the .blend and registering it, leaving an
    // orphan library file the user can neither see nor place. Let the inner call fail first,
    // with a message that says what happened.
    timeoutMs: 120000, maxBuffer: 2 * 1024 * 1024,
  });

  if (r.error)    return `ERROR: ${r.error.message}`;
  if (r.code !== 0) return `ERROR (exit ${r.code}): ${(r.stderr || r.stdout || '').trim()}`;
  require('./brush-previews').kick('save');
  return (r.stdout || '').trim() || 'Brush saved.';
}

async function toolUseBrush(input, _state, _cfg) {
  const { name, x, y, z, instance_name } = input;
  if (!name) return 'ERROR: name required';

  const argv = ['--name', name];
  if (x !== undefined && x !== null) argv.push('--x', String(x));
  if (y !== undefined && y !== null) argv.push('--y', String(y));
  if (z !== undefined && z !== null) argv.push('--z', String(z));
  if (instance_name)                 argv.push('--instance-name', instance_name);

  const r = await spawnNode(path.join(__dirname, 'use_brush.js'), argv, {
    // Longer than the 90 s the child allows its own Blender call: if the OUTER timeout fires
    // first, the child is killed between writing the .blend and registering it, leaving an
    // orphan library file the user can neither see nor place. Let the inner call fail first,
    // with a message that says what happened.
    timeoutMs: 120000, maxBuffer: 2 * 1024 * 1024,
  });

  if (r.error)    return `ERROR: ${r.error.message}`;
  if (r.code !== 0) return `ERROR (exit ${r.code}): ${(r.stderr || r.stdout || '').trim()}`;
  return (r.stdout || '').trim() || 'Brush placed.';
}

async function toolApplyMaterial(input) {
  const name = input && input.name;
  if (!name) return 'ERROR: name required';
  // S3: resolve through the runtime resolver _mat() (palette_materials/*.blend too); the brushes dir follows PHOENIX_BRUSHES_DIR (read per call)
  const BR = process.env.PHOENIX_BRUSHES_DIR || path.join(__dirname, 'brushes');
  const pyFwd = path.join(BR, 'phoenix_brushes.py').replace(/\\/g, '/');
  const libFwd = path.join(BR, 'lib').replace(/\\/g, '/');
  const code = [
    'import bpy',
    "exec(open(" + JSON.stringify(pyFwd) + ").read())",
    "_LIB_DIR = " + JSON.stringify(libFwd),
    '_n = ' + JSON.stringify(name),
    '_m = _mat(_n)',
    "_sel = [o for o in bpy.context.selected_objects if o.type == 'MESH']",
    "if _m is None:\n    print('ERROR: material not found: ' + _n)",
    "elif not _sel:\n    print('ERROR: select a mesh object in Blender first')",
    "else:\n    for _o in _sel:\n        if _o.data.materials:\n            _o.data.materials[0] = _m\n        else:\n            _o.data.materials.append(_m)\n    print('APPLIED:' + _n + ' to ' + str(len(_sel)) + ' object(s)')",
  ].join('\n');
  try {
    const r = await callBlender(code, { label: 'apply material ' + name });
    const o = (r.stdout || r.output || '').trim();
    if (r.status === 'error') return 'ERROR: ' + (r.message || o);
    if (/error/i.test(o)) return o.replace(/^ERROR:\s*/i, 'ERROR: ');
    return o || 'Material applied.';
  } catch (e) { return 'ERROR: ' + e.message; }
}

async function toolRenameAsset(input) {
  const { category, name } = input || {};
  const label = (input && typeof input.label === 'string') ? input.label.trim() : '';
  if (!category || !name) return 'ERROR: category and name required';
  const labels = loadLibraryLabels();
  if (!labels.assets) labels.assets = {};
  const key = category + '/' + name;
  if (label) labels.assets[key] = label; else delete labels.assets[key];
  saveLibraryLabels(labels);
  return label ? ('Renamed to "' + label + '"') : 'Label cleared';
}

async function toolRenameBrush(input) {
  const { slug, display } = input || {};
  if (!slug || !display) return 'ERROR: slug and display required';
  const REG = path.join(process.env.PHOENIX_BRUSHES_DIR || path.join(__dirname, 'brushes'), 'registry.json');
  try {
    // the read-modify-write of the registry runs under the brush lock (a running save would otherwise lose or overwrite the rename); the body is sync
    const BL = require('./brush-lock');
    const res = BL.withLock(() => {
      const reg = JSON.parse(fs.readFileSync(REG, 'utf8'));
      if (!reg.brushes || !reg.brushes[slug]) return { err: 'brush not found: ' + slug };
      reg.brushes[slug].display = String(display).trim();
      writeFileAtomic(REG, JSON.stringify(reg, null, 2));
      return { display: reg.brushes[slug].display };
    });
    if (res.ok === false) return 'ERROR: ' + BL.SAVE_RUNNING;
    if (res.err) return 'ERROR: ' + res.err;
    require('./brush-previews').kick('rename');
    return 'Renamed brush to "' + res.display + '"';
  } catch (e) { return 'ERROR: ' + e.message; }
}

// M10: triangle count of a staged GLB from its JSON chunk alone (no Blender, no binary chunk read). Only files listStagedFiles() knows are
// reachable, so a traversal name never resolves. -> { ok:true, tris } | { ok:false, error }
function assetFaces(category, name) {
  let fd = null;
  try {
    if (typeof category !== 'string' || typeof name !== 'string' || !name.toLowerCase().endsWith('.glb')) return { ok: false, error: 'invalid asset' };
    const hit = listStagedFiles().find(f => f.category === category && f.name === name);
    if (!hit) return { ok: false, error: 'asset not found' };
    fd = fs.openSync(hit.path, 'r');
    const head = Buffer.alloc(20);
    if (fs.readSync(fd, head, 0, 20, 0) < 20 || head.toString('latin1', 0, 4) !== 'glTF' || head.toString('latin1', 16, 20) !== 'JSON') return { ok: false, error: 'not a GLB' };
    const len = head.readUInt32LE(12);
    if (len < 2 || len > 8 * 1024 * 1024) return { ok: false, error: 'not a GLB' };   // sweep 3 I: a real JSON chunk is far smaller than 8 MB
    const buf = Buffer.alloc(len);
    if (fs.readSync(fd, buf, 0, len, 20) < len) return { ok: false, error: 'not a GLB' };
    const j = JSON.parse(buf.toString('utf8'));
    const acc = Array.isArray(j.accessors) ? j.accessors : [];
    let idx = 0;
    for (const m of (Array.isArray(j.meshes) ? j.meshes : [])) for (const p of (m.primitives || [])) {
      if (p.mode !== undefined && p.mode !== 4) continue;
      const ai = p.indices !== undefined ? p.indices : (p.attributes && p.attributes.POSITION);
      const c = acc[ai] && acc[ai].count;
      if (Number.isSafeInteger(c) && c >= 0) idx += Math.floor(c / 3);
    }
    if (!Number.isSafeInteger(idx)) return { ok: false, error: 'unreadable' };
    return { ok: true, tris: idx };
  } catch (e) { return { ok: false, error: 'unreadable' }; }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} } }
}

async function toolAssetToUnreal(input, _state, cfg) {
  try {
    const hit = listStagedFiles().find(f => f.category === input.category && f.name === input.name);
    if (!hit) throw new Error('Asset not found in staging');
    const mod = require('./brush-to-unreal');
    const slug = (hit.category + '_' + path.basename(hit.name, path.extname(hit.name))).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!slug) throw new Error('Asset name has no usable Unreal folder name');
    const destPath = '/Game/PhoenixAssets/' + slug;
    const imported = await mod.importIntoUnreal(hit.path, destPath, cfg);
    if (!imported.count) throw new Error('Unreal import is empty');
    if (imported.flatMaterials.length) throw new Error('Materials have no parameters: ' + imported.flatMaterials.join(', '));
    const saved = await mod.saveImportedAssets(imported.assets, cfg);
    return 'Imported into ' + destPath + ': ' + imported.count + ' assets; saved ' + saved.saved + ' packages' + (saved.failed.length ? '; save failed: ' + saved.failed.join(', ') : '') + '; level NOT saved';
  } catch (e) { return 'ASSET_TO_UNREAL_ERROR: ' + e.message; }
}

async function toolDeleteAsset(input) {
  const r = require('./library-trash').trashAsset(input && input.category, input && input.name);
  return r.ok ? 'Moved asset to trash' : 'ERROR: ' + r.error;
}

// ─── remesh_asset (v1.9 M9) — Meshy remesh, paid cloud, opt-in ────────────────────────────────────────────────────────
// Consent is code, not a prompt: Settings opt-in (cfg.remesh.enabled), a stored key, and never a chat turn in Ask mode.
// Holds no GPU and no Blender lock; ONE remesh at a time (own flag, set before the first await).
let remeshInFlight = false;
// F1: a create that timed out / lost its connection after sending may have been charged. For 15 min nothing but the Library button may
// retry THAT asset (a model / agent retrying would pay twice). The listener (server.js) shows the warning to the UI directly.
const MAYBE_CHARGED_MS = 15 * 60 * 1000;
// Sweep 3b: the paid-task records and the maybe-charged blocks live in remesh-store.js (session/remesh-tasks.json): they survive a restart.
//   block: asset path -> time (the 15-minute retry block).  task: sha256(uploaded bytes)+params -> { taskId } for a Meshy task that exists but whose GLB is
//   not yet written to staging. An identical remesh RECONCILES that task (GET status -> download / keep polling / clear) and never creates a second one.
const remeshStore = require('./remesh-store');
const crypto = require('crypto');
const remeshEvents = new (require('events').EventEmitter)();
function remeshBusy() { return remeshInFlight; }
// M10: the running job, for the asset badge — {asset:'<category>/<name>', progress} or null (never the key).
let remeshJob = null;
function remeshStatus() { return remeshJob ? { running: true, asset: remeshJob.asset, progress: remeshJob.progress } : { running: false }; }
const remeshTag = (n) => (n >= 1000 ? +(n / 1000).toFixed(1) : +(n / 1000).toFixed(3)) + 'k';
async function toolRemeshAsset(input, _state, cfg, opts) {
  opts = opts || {};
  if (opts.remote === true) return 'REJECTED: Only on the laptop: paid jobs (Meshy, fal.ai).';   // LC2i: a turn that came from a paired phone (POST /chat sets it) - Auto mode does not unlock a paid job for the phone
  const rc = (cfg && cfg.remesh && typeof cfg.remesh === 'object') ? cfg.remesh : {};
  if (rc.enabled !== true) return 'REJECTED: remesh uploads meshes to Meshy (paid) — enable it in Settings → Cloud & keys';
  const secrets = require('./providers/secrets');
  const key = secrets.getKey('meshy');
  if (!key) return 'REJECTED: no Meshy API key — add it in Settings → Cloud & keys';
  // D1 (Amendment 1): default-deny. Allowed: (a) the Library button (/action passes its own marker uiButton:true), (b) MCP (/mcp/call: mode:'auto',
  // runState without a mode), (c) a chat turn only when runTurn's resolved runState.mode === 'auto'. `background` plays NO role (/chat sets it too).
  const rsMode = opts.runState && opts.runState.mode;
  const allowed = opts.uiButton === true || rsMode === 'auto' || (opts.mode === 'auto' && rsMode === undefined);
  if (!allowed) return "REJECTED: remesh runs in Auto or from the Library's Remesh button (it uploads the mesh and spends credits).";
  if (remeshInFlight) return 'BUSY: a remesh is already running';
  remeshInFlight = true;
  let doneAsset = null;
  try {
    input = input || {};
    let name = typeof input.name === 'string' ? input.name.trim() : '';
    let category = typeof input.category === 'string' ? input.category.trim() : '';
    if (!name) return 'ERROR: name required (a staged .glb from list_assets)';
    if (!category && name.includes('/')) { const i = name.indexOf('/'); category = name.slice(0, i); name = name.slice(i + 1); }
    const hits = listStagedFiles().filter(f => f.name === name && (!category || f.category === category));
    if (!hits.length) return 'ERROR: staged file not found: ' + (category ? category + '/' : '') + name;
    if (hits.length > 1) return 'ERROR: ' + name + ' exists in several categories (' + hits.map(h => h.category).join(', ') + ') — pass category';
    const src = hits[0];
    const topology = input.topology === undefined || input.topology === null ? (rc.topology || 'quad') : input.topology;
    const target = input.target_polycount === undefined || input.target_polycount === null ? (rc.targetPolycount === undefined ? 20000 : rc.targetPolycount) : input.target_polycount;
    // Sweep 3e: the file is read ONCE; the key is the sha-256 of exactly these bytes + the parameters, and the SAME buffer is what gets uploaded - hash and upload
    // can never describe different content. Not hashable (unreadable) = refused BEFORE anything is sent. A file over the upload limit gets no key; the remesh refuses it
    // by size before any request.
    let resumeKey = null, fileBytes;
    const limitMB = Number.isFinite(rc.maxUploadMB) && rc.maxUploadMB > 0 ? rc.maxUploadMB : 60;
    try {
      const st0 = fs.statSync(src.path);
      if (!st0.isFile()) return 'ERROR: ' + src.name + ' is not a file — nothing was sent';
      if (st0.size > limitMB * 1048576) {
        const mb = st0.size / 1048576;
        return 'ERROR: ' + src.name + ' is ' + Number(mb.toFixed(mb < 1 ? 3 : 1)) + ' MB — larger than the remesh upload limit (' + limitMB + ' MB, Settings → Cloud & keys)';
      }
      fileBytes = fs.readFileSync(src.path);
      resumeKey = crypto.createHash('sha256').update(fileBytes).digest('hex') + '|' + String(topology) + '|' + String(target);
    } catch (e) { return 'ERROR: could not read ' + src.name + ' to prepare the remesh (' + ((e && e.message) || e) + ') — nothing was sent'; }
    // Sweep 3f: no key + buffer = no request. The tool never lets the provider read the path itself.
    if (!resumeKey || !Buffer.isBuffer(fileBytes)) return 'ERROR: could not prepare ' + src.name + ' for the remesh — nothing was sent';
    const resume = resumeKey ? remeshStore.getTask(resumeKey) : null;
    // an unreadable store file is NOT an empty store: no NEW paid submission until it is fixed (resuming a known task is still fine)
    if (!resume && remeshStore.health().unreadable) return 'ERROR: remesh-tasks.json (the record of paid Meshy tasks, in Phoenix\'s session folder) is unreadable — fix it, or delete it after checking your Meshy dashboard (Tasks) for unfinished remeshes, then try again (it may also just be locked by another program for a moment). Nothing was sent.';
    // Sweep 3c: when a record could not be written to disk (file locked / disk full) the in-process mirror still protects THIS session, but a restart
    // would lose it - so every error says so and names the Meshy task to check on the dashboard.
    let persistFailId = null, intentUnsaved = false;
    const warn = () => (persistFailId ? ' — the paid-task record could not be saved (Meshy task ' + persistFailId + '): check your Meshy dashboard before retrying, and do not restart Phoenix before this remesh is finished' : '');
    // Sweep 3e: an UNRESOLVED submission intent (a create that was or may have been sent: timeout, 5xx, Phoenix died mid-POST) for this very content blocks automatic
    // resubmission. Chat / MCP never override it. The Library button may, but only after the 15-minute hold and with a warning in the result.
    let overrideNote = '', prevIntentAt = null;
    if (!resume && resumeKey) {
      const intentAt = remeshStore.getIntent(resumeKey);
      if (intentAt !== null) {
        const ageMin = (Date.now() - intentAt) / 60000, holdMin = remeshStore.HOLD_MS / 60000;
        if (opts.uiButton !== true) return "REJECTED: the last remesh of " + src.name + " may have been created and charged — check your Meshy dashboard (Tasks); retry from the Library's Remesh button.";
        if (ageMin < holdMin) return 'REJECTED: the last remesh of ' + src.name + ' may have been created and charged ' + Math.max(1, Math.round(ageMin)) + ' min ago — check your Meshy dashboard (Tasks) first; the Library button can retry after ' + holdMin + ' minutes.';
        overrideNote = ' ⚠ The earlier attempt for this mesh was never confirmed and may have been charged — check your Meshy dashboard (Tasks) for a duplicate.';
        prevIntentAt = intentAt;   // kept (original timestamp) unless THIS attempt succeeds or reconciles it
        // shown when the override STARTS, and appended to every result of this attempt
        try { remeshEvents.emit('maybe-charged', 'Retrying ' + src.name + ' after an unconfirmed earlier attempt.' + overrideNote); } catch (_) { /* a listener must never break the tool */ }
      }
    }
    const fin = (text) => text + overrideNote;
    // a failure that proves NOTHING was sent / charged resolves the intent THIS attempt wrote - but an earlier unresolved one (a Library override) is put back with its original time
    const clearOwnIntent = () => { if (!resumeKey) return; if (prevIntentAt !== null) remeshStore.setIntent(resumeKey, prevIntentAt); else remeshStore.delIntent(resumeKey); };
    const meshy = require('./providers/meshy');
    remeshJob = { asset: src.category + '/' + src.name, progress: 0 };
    doneAsset = remeshJob.asset;
    let lastPct = 0;
    try { remeshEvents.emit('progress', { asset: remeshJob.asset, pct: 0 }); } catch (_) { /* a listener must never break the tool */ }   // M10 R2: every start path (Library, chat/Auto, MCP) shows the % on the tile
    if (typeof opts.onStart === 'function') { try { opts.onStart(remeshJob.asset); } catch (_) { /* a listener must never break the tool */ } }
    const meshyOpts = {
      topology, targetPolycount: target, key, baseUrl: rc.meshyBase, maxUploadMB: rc.maxUploadMB,
      pollMs: rc.pollMs, timeoutMs: rc.timeoutMs, createTimeoutMs: rc.createTimeoutMs, requestTimeoutMs: rc.requestTimeoutMs, maxDownloadBytes: rc.maxDownloadBytes, downloadStallMs: rc.downloadStallMs, downloadTimeoutMs: rc.downloadTimeoutMs,   // test seams (config-file only; the Settings route never accepts them)
      resumeTaskId: resume ? resume.taskId : undefined,
      bytes: fileBytes, requireBytes: true,
      // persisted right before the create POST leaves (so a crash mid-POST leaves a trace). FAIL CLOSED (3f): if the intent did not reach the disk (or no room), NO request is made
      beforeCreate: () => { let ok = false; try { ok = !!resumeKey && remeshStore.setIntent(resumeKey, Date.now()) === true; } catch (_) { ok = false; } if (!ok) intentUnsaved = true; return ok; },
      // recorded the moment the create succeeded (replacing the intent): from here on the task is paid work that must stay recoverable until its GLB is staged
      onCreated: (id) => { if (resumeKey && remeshStore.taskReplacesIntent(resumeKey, { taskId: id, at: Date.now() }) === false) persistFailId = id; },
      onProgress: (p) => {
        const q = Math.round(Number(p) || 0);
        if (remeshJob) remeshJob.progress = q;
        if (q !== lastPct && remeshJob) { lastPct = q; try { remeshEvents.emit('progress', { asset: remeshJob.asset, pct: q }); } catch (_) { /* a listener must never break the tool */ } }
        if (typeof opts.onProgress === 'function') opts.onProgress(p);
      }, signal: opts.signal,
    };
    fileBytes = null;   // sweep 3f: our own reference is dropped once the buffer is handed over (the provider drops its reference right after the POST)
    const r = await meshy.remesh(src.path, meshyOpts);
    if (!r.ok) {
      // the store could not secure the submission: nothing was sent
      if (r.code === 'refused') {
        clearOwnIntent();
        return fin('ERROR: could not record the submission — nothing was sent. Phoenix\'s safety record (session/remesh-tasks.json) could not be written or is full; fix that (or wait a moment if another program holds the file) and try again.');
      }
      // Meshy itself ended the task (FAILED / CANCELED / gone): nothing is recoverable or pending any more
      if (r.terminal && resumeKey) remeshStore.delTask(resumeKey);
      // a failure that proves nothing was sent / charged (refused request, connect error, cancelled before sending) resolves the intent; a timeout / 5xx / lost answer keeps it
      if (!r.taskId && r.code !== 'create_timeout' && resumeKey && !resume) clearOwnIntent();
      // the task finished and is paid, only the download failed: the record (written at create time) stays; the next identical remesh downloads it again
      if (r.downloadable && r.taskId) {
        return 'ERROR: ' + r.error + ' — the remesh itself finished and is already paid; press Remesh again to download it again (no second charge).' + warn() + overrideNote;
      }
      if (r.taskId && !r.terminal) {
        if (r.cancelConfirmed === true) { if (resumeKey) remeshStore.delTask(resumeKey); }   // Meshy confirmed the cancel: nothing is pending
        else {
          // the cancel was NOT confirmed: the task may still run and be charged. Keep the task id - an identical retry reconciles THAT task
          const msg = r.error + ' — Meshy did not confirm the cancel, so the task may still be charged. Pressing Remesh again with the same settings checks THAT task (no second charge).' + warn();
          try { remeshEvents.emit('maybe-charged', msg); } catch (_) { /* a listener must never break the tool */ }
          return 'ERROR: ' + msg + overrideNote;
        }
      }
      if (r.code === 'create_timeout') {
        // the intent written before the POST stays: it is the hold. (If even that could not be written, only this session is protected - say so.)
        try { remeshEvents.emit('maybe-charged', r.error); } catch (_) { /* a listener must never break the tool */ }
        return 'ERROR: ' + r.error + warn() + overrideNote;
      }
      return 'ERROR: ' + r.error + warn() + overrideNote;
    }
    const stem = src.name.replace(/[.]glb$/i, '');
    const tag = '_meshy_' + (topology === 'triangle' ? 'tri' : 'quad') + remeshTag(target);
    const dir = path.dirname(src.path);
    let outName = stem + tag + '.glb';
    for (let n = 2; ; n++) {
      try { fs.writeFileSync(path.join(dir, outName), r.glb, { flag: 'wx' }); break; }
      catch (e) {
        if (e && e.code === 'EEXIST' && n < 1000) { outName = stem + tag + '_' + n + '.glb'; continue; }
        // the task is paid and its record stays: pressing Remesh again downloads it again once the disk problem is fixed
        return 'ERROR: could not write ' + outName + ': ' + ((e && e.message) || e) + ' — the remesh itself finished and is already paid; fix this and press Remesh again (no second charge).' + warn() + overrideNote;
      }
    }
    if (resumeKey) remeshStore.delTask(resumeKey);   // only now - the GLB is staged
    const secs = Math.round(r.ms / 1000);
    let text = 'Remeshed ' + src.name + ' → ' + outName + ' (' + (topology === 'triangle' ? 'triangle' : 'quad') + ', ~' + target + ', ' +
      (r.credits === null ? '? credits' : r.credits + ' credits') + ', ' + secs + ' s). Textures re-baked by Meshy.';
    const b = await meshy.balance({ key, baseUrl: rc.meshyBase });
    if (b.ok) text += ' Balance: ' + b.balance + ' credits.';
    text += ' Not in the scene — import_asset next. Meshy normalises the size — check the scale after import.';
    return text + overrideNote;
  } catch (e) {
    return 'ERROR: ' + ((e && e.message) || e);
  } finally {
    remeshInFlight = false;
    remeshJob = null;
    // M10 D2: ANY end of a job (ok, error, chat / Auto / MCP / Library start) tells the page to drop the badge + the chat line
    if (doneAsset) { try { remeshEvents.emit('done', doneAsset); } catch (_) { /* a listener must never break the tool */ } }
  }
}

// ─── Meshy image → 3D (v1.10.2 C) — paid cloud, started ONLY by the UI dialog's confirmed request ───────────────────────
// The tool `image_to_3d {engine:'meshy'}` never sends (it answers NEEDS_CONFIRM). meshyImageTo3d() is the ONE function that does, and it refuses unless
// the caller (POST /action, after every server check) passes opts.uiConfirmed === true. One job at a time (own flag, set before the first await): NOT jobs.js
// (that is the GPU generation slot), NOT the Blender lock. Never a second create, never an automatic retry; a started task is never DELETEd.
const meshyI2dEvents = new (require('events').EventEmitter)();   // 'progress' {pct,status,image} · 'done' {ok,text,file?,credits?,charged?}
let meshyI2dInFlight = false;
let meshyI2dJob = null;   // { controller, pct, status, image, taskId } — never the key
function meshyI2dBusy() { return meshyI2dInFlight; }
const meshyI2dCancellable = (j) => !!j && (!j.status || j.status === 'STARTING' || j.status === 'PENDING');
function meshyI2dStatus() {
  const j = meshyI2dJob;
  if (!meshyI2dInFlight || !j) return { running: false };
  return { running: true, pct: j.pct, status: scrubMeshy(j.status), image: scrubMeshy(j.image), cancellable: meshyI2dCancellable(j) };
}
function meshyI2dCancel() {
  const j = meshyI2dJob;
  if (!meshyI2dInFlight || !j) return { ok: false, text: 'No Meshy image → 3D is running.' };
  if (!meshyI2dCancellable(j)) return { ok: false, text: 'Meshy cannot stop a task that already started — it finishes and is charged; Phoenix keeps waiting and saves the result.' };
  try { j.controller.abort(); } catch (_) { /* gone */ }
  return { ok: true, text: 'Cancelling — Phoenix asks Meshy for the task state and deletes the task only if Meshy has not started it (then nothing is charged); a started task finishes and is charged.' };
}
// every string that leaves the server about a Meshy run goes through this: the key and data URIs are dropped
function scrubMeshy(text) {
  let s = String(text == null ? '' : text);
  try { const k = require('./providers/secrets').getKey('meshy'); if (k) s = s.split(k).join('[key]'); } catch (_) { /* no key store */ }
  return s.replace(/\bdata:[a-z0-9.+-]+\/[^"'\s]*/gi, '[data]').replace(/base64,[A-Za-z0-9+/=]*/gi, '[data]');
}
// req = { image:<abs path>, options:<normalized>, category, state? }  ->  { ok, text, file?, abs?, name?, category?, credits?, taskId?, charged? }
async function meshyImageTo3d(req, cfg, opts) {
  const meshy = require('./providers/meshy');
  const sendText = (ok, text, extra) => Object.assign({ ok, text: scrubMeshy(text) }, extra || {});
  if (!opts || opts.uiConfirmed !== true) return sendText(false, 'REJECTED: a Meshy run spends credits and starts only from the confirmed dialog in Phoenix — nothing was sent.', { rejected: true });
  if (meshyI2dInFlight) return sendText(false, 'BUSY: a Meshy image → 3D is already running', { busy: true });
  meshyI2dInFlight = true;   // before the first await: two starts can never both pass
  const job = { controller: new AbortController(), pct: 0, status: 'STARTING', image: '', taskId: null };
  meshyI2dJob = job;
  let payload = null;
  const emit = (ev, p) => { try { meshyI2dEvents.emit(ev, p); } catch (_) { /* a listener must never break the tool */ } };
  try {
    req = (req && typeof req === 'object') ? req : {};
    const image = typeof req.image === 'string' ? req.image : '';
    job.image = image ? scrubMeshy(path.basename(image)) : '';
    const norm = meshy.normalizeImageTo3dOptions(req.options);
    if (!image || !norm.ok || !require('util').isDeepStrictEqual(norm.options, req.options)) return (payload = sendText(false, 'ERROR: the image or the options are not valid — nothing was sent.'));
    const options = norm.options;
    const category = (typeof req.category === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(req.category)) ? req.category : 'item';
    const key = require('./providers/secrets').getKey('meshy');
    if (!key) return (payload = sendText(false, 'ERROR: no Meshy API key — add it in Settings → Cloud & keys — nothing was sent.'));
    const mc = (cfg && cfg.meshyImageTo3d && typeof cfg.meshyImageTo3d === 'object') ? cfg.meshyImageTo3d : {};   // test seams, config file only
    const base = cfg && cfg.remesh && cfg.remesh.meshyBase;
    emit('progress', { pct: 0, status: 'STARTING', image: job.image });
    const b0 = await meshy.balance({ key, baseUrl: base, timeoutMs: mc.requestTimeoutMs });
    const balanceBefore = b0.ok ? b0.balance : null;
    const r = await meshy.imageTo3d(image, {
      options, key, baseUrl: base, signal: job.controller.signal,
      pollMs: mc.pollMs, maxPollMs: mc.maxPollMs, timeoutMs: mc.timeoutMs, createTimeoutMs: mc.createTimeoutMs, requestTimeoutMs: mc.requestTimeoutMs,
      maxDownloadBytes: mc.maxDownloadBytes, downloadStallMs: mc.downloadStallMs, downloadTimeoutMs: mc.downloadTimeoutMs,
      onCreated: (id) => { job.taskId = id; if (opts && typeof opts.onCreated === 'function') { try { opts.onCreated(id); } catch (_) { /* a callback must never break the run */ } } },
      onProgress: (p) => {
        job.pct = Math.max(0, Math.min(100, Math.round(Number(p && p.pct) || 0))); job.status = (['PENDING', 'IN_PROGRESS', 'SUCCEEDED', 'FAILED', 'CANCELED'].includes(p && p.status) ? p.status : ((p && p.status) ? 'UNKNOWN' : '')) || job.status;
        emit('progress', { pct: job.pct, status: job.status, image: job.image });
      },
    });
    if (!r.ok) return (payload = sendText(false, r.error, { charged: r.charged || 'maybe', taskId: r.taskId || null, code: r.code }));
    // the result is paid: write it to staging at once (never overwriting)
    const stem = scrubMeshy(path.basename(image, path.extname(image))) || 'mesh';
    const tag = options.remesh ? '_meshy_' + (options.topology === 'triangle' ? 'tri' : 'quad') + remeshTag(options.targetPolycount) : '_meshy';
    const dir = path.join(STAGING_BASE, category);
    let outName = stem + tag + '.glb';
    const paidKept = (why) => sendText(false, 'ERROR: ' + why + ' — the task is paid; its result stays on the Meshy dashboard (Tasks) for 3 days (task ' + r.taskId + ').', { charged: 'yes', taskId: r.taskId });
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* the containment check below says what is wrong */ }
    try {
      const realBase = fs.realpathSync(STAGING_BASE), realDir = fs.realpathSync(dir);
      const rel = path.relative(realBase, realDir);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return (payload = paidKept('the staging folder "' + category + '" points outside staging, so nothing was written'));
    } catch (e) { return (payload = paidKept('the staging folder could not be checked (' + ((e && e.code) || 'error') + '), so nothing was written')); }
    for (let n = 2; ; n++) {
      try { fs.writeFileSync(path.join(dir, outName), r.glb, { flag: 'wx' }); break; }
      catch (e) {
        if (e && e.code === 'EEXIST' && n < 1000) { outName = stem + tag + '_' + n + '.glb'; continue; }
        return (payload = sendText(false, 'ERROR: could not write ' + outName + ': ' + ((e && e.message) || e) + ' — the task is paid; its result stays on the Meshy dashboard (Tasks) for 3 days (task ' + r.taskId + ').', { charged: 'yes', taskId: r.taskId }));
      }
    }
    const abs = path.join(dir, outName);
    const b1 = await meshy.balance({ key, baseUrl: base, timeoutMs: mc.requestTimeoutMs });
    const balanceAfter = b1.ok ? b1.balance : null;
    try {
      require('./records').appendRecord({ kind: 'mesh', path: abs, workflow: 'meshy_image_to_3d', parent: scrubMeshy(image), category, engine: 'meshy', model: options.model, options,
        credits: r.credits, taskId: r.taskId, balanceBefore, balanceAfter });
    } catch (_) { /* a failing record never fails the run */ }
    if (req.state && typeof req.state === 'object') {
      if (!Array.isArray(req.state.staged)) req.state.staged = [];
      if (!req.state.staged.includes(outName)) req.state.staged.push(outName);
    }
    const text = 'Meshy made ' + outName + ' from ' + path.basename(image) + ' (' + options.model + ', ' + (r.credits === null ? '?' : r.credits) + ' credits, ' + Math.round(r.ms / 1000) + ' s).' +
      (balanceAfter !== null ? ' Balance: ' + balanceAfter + ' credits.' : '');
    return (payload = sendText(true, text, { file: category + '/' + outName, abs, name: outName, category, credits: r.credits, taskId: r.taskId, charged: 'yes' }));
  } catch (e) {
    return (payload = sendText(false, 'ERROR: ' + ((e && e.message) || e), { charged: job.taskId ? 'yes' : 'maybe', taskId: job.taskId }));
  } finally {
    meshyI2dInFlight = false;
    meshyI2dJob = null;
    if (payload) emit('done', { ok: payload.ok, text: payload.text, file: payload.file, credits: payload.credits, charged: payload.charged, taskId: payload.taskId });
  }
}

// ─── make_video (v1.10 V3) — fal.ai Kling 3 Pro image-to-video, paid cloud, opt-in ───────────────────────────────────────
// Same safety shape as remesh_asset: opt-in (Settings → Cloud & keys), key, default-deny, ONE job at a time, the submission INTENT is on disk before
// the request leaves (fail closed), the request id is recorded on submit and removed only after the mp4 is on disk, an unresolved intent holds 15 min,
// an identical retry with a recorded request id polls that request instead of submitting again.
const videoStore = require('./video-tasks');
const videoEvents = new (require('events').EventEmitter)();
let videoInFlight = false;
let videoJob = null;   // { id, controller, pct, status, queuePosition } — never the key
let videoSeq = 0;
function videoBusy() { return videoInFlight; }
function videoStatus() { return videoJob ? { running: true, id: videoJob.id, pct: videoJob.pct, status: videoJob.status, queuePosition: videoJob.queuePosition } : { running: false }; }
function videoCancel() {
  if (!videoJob) return { ok: false, error: 'no video is rendering' };
  try { videoJob.controller.abort(); } catch (_) { /* gone */ }
  return { ok: true, id: videoJob.id };
}
const VIDEO_CANCEL_OK = 'cancel requested — fal may still bill the seconds already rendered';
const VIDEO_CANCEL_UNCONFIRMED = 'cancel not confirmed — the job may still be charged; Make video again with the same shot checks that job';
const videoRel = (abs) => { const rel = path.relative(__dirname, abs); return (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) ? rel.split(path.sep).join('/') : abs; };

// output/video/<slug of shot 1 prompt>_<stamp>_<rand4>_fal.mp4, flag 'wx' (never overwrites); a failed write leaves no partial file
function writeVideoFile(buf, promptText) {
  const dir = path.join(__dirname, 'output', 'video');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
  const slug = (String(promptText || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')) || 'video';
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
  for (let n = 0; n < 50; n++) {
    const abs = path.join(dir, slug + '_' + stamp + '_' + crypto.randomBytes(2).toString('hex') + '_fal.mp4');
    try { fs.writeFileSync(abs, buf, { flag: 'wx' }); return { ok: true, abs }; }
    catch (e) {
      if (e && e.code === 'EEXIST') continue;
      try { fs.unlinkSync(abs); } catch (_) { /* nothing partial to remove */ }
      return { ok: false, error: (e && e.message) || String(e) };
    }
  }
  return { ok: false, error: 'no free file name in output/video' };
}

// Every outgoing text of the video path (tool results, SSE, route JSON) goes through this: the active fal key (and its URL-encoded form / either half of an
// id:secret key) never leaves the server, not even inside an unexpected exception message.
function scrubFalKey(text) {
  let s = String(text == null ? '' : text);
  let key = null;
  try { key = require('./providers/secrets').getKey('fal'); } catch (_) { /* no key store */ }
  return key ? require('./providers/fal-video').scrubSecret(s, key) : s;
}

// The gate: opt-in, key, the Storyboard button / its routes only (spec-owner decision: NO chat path - Ask, Auto or MCP - ever submits a paid video), one job at a time.
// -> the REJECTED/BUSY text, or '' when the call may go on.
function videoGate(cfg, opts) {
  opts = opts || {};
  const fc = (cfg && cfg.video && cfg.video.fal && typeof cfg.video.fal === 'object') ? cfg.video.fal : {};
  if (fc.enabled !== true) return 'REJECTED: video uploads keyframes to fal.ai (paid) — enable it in Settings → Cloud & keys';
  if (!require('./providers/secrets').getKey('fal')) return 'REJECTED: no fal.ai API key — add it in Settings → Cloud & keys';
  if (opts.uiButton !== true) return "REJECTED: video runs only from the Storyboard's Make video button (it spends fal credit and needs your confirmation of the cost).";
  if (videoInFlight && opts.ignoreBusy !== true) return 'BUSY: a video is already rendering';
  return '';
}

// -> { ok:true, path, abs, url, seconds, estUsd, requestId, line } | { ok:false, error }   (error = the text a tool result shows)
async function makeVideo(job, cfg, opts) {
  opts = opts || {};
  const fc = (cfg && cfg.video && cfg.video.fal && typeof cfg.video.fal === 'object') ? cfg.video.fal : {};
  const no = (error) => ({ ok: false, error: scrubFalKey(error) });
  const denied = videoGate(cfg, opts);
  if (denied) return no(denied);
  if (opts.confirmed !== true) return no('REJECTED: a paid video needs the cost confirmed first — click Make video on the shot. Nothing was sent.');
  const key = require('./providers/secrets').getKey('fal');
  videoInFlight = true;
  const fal = require('./providers/fal-video');
  try { job = fal.normalizeJob(job, cfg); } catch (_) { /* planJob refuses what it cannot read */ }   // audio = job.audio ?? config video.fal.audio ?? true, ONCE, before the estimate and the request
  const myJob = { id: ++videoSeq, controller: new AbortController(), pct: 0, status: 'STARTING', queuePosition: null };
  videoJob = myJob;
  const emit = (ev, payload) => { try { videoEvents.emit(ev, payload); } catch (_) { /* a listener must never break the tool */ } };
  let ended = null;
  try {
    // the mandatory cost line (contract 4): no finite estimate = nothing is sent
    const est = fal.estimate(job, cfg);
    if (!est.ok) return (ended = no('ERROR: ' + est.error));
    const line = est.line;
    if (!line) return (ended = no('ERROR: no cost estimate — nothing was sent'));
    const built = fal.buildRequest(job, { outputDir: path.join(__dirname, 'output'), cwd: __dirname });
    if (!built.ok) return (ended = no('ERROR: ' + built.error));
    const input = built.input;
    const recKey = crypto.createHash('sha256').update(JSON.stringify(input)).update('|' + (fc.model || fal.DEFAULT_MODEL)).digest('hex');   // the request body without the key
    const resume = videoStore.getTask(recKey);
    if (!resume && videoStore.health().unreadable) return (ended = no('ERROR: video-tasks.json (the record of paid fal.ai requests, in Phoenix\'s session folder) is unreadable — fix it, or delete it after checking your fal dashboard (Requests) for unfinished videos, then try again (it may also just be locked by another program for a moment). Nothing was sent.'));
    let persistFailId = null, overrideNote = '', prevIntentAt = null;
    const warn = () => (persistFailId ? ' — the paid-request record could not be saved (fal request ' + persistFailId + '): check your fal dashboard before retrying, and do not restart Phoenix before this video is finished' : '');
    if (!resume) {
      const intentAt = videoStore.getIntent(recKey);
      if (intentAt !== null) {
        const ageMin = (Date.now() - intentAt) / 60000, holdMin = videoStore.HOLD_MS / 60000;
        if (opts.uiButton !== true) return (ended = no('REJECTED: the last video of this shot may have been created and charged — check your fal dashboard (Requests); retry from the Storyboard\'s Make video button.'));
        if (ageMin < holdMin) return (ended = no('REJECTED: the last video of this shot may have been created and charged ' + Math.max(1, Math.round(ageMin)) + ' min ago — check your fal dashboard (Requests) first; Make video can retry after ' + holdMin + ' minutes.'));
        overrideNote = ' ⚠ The earlier attempt for this shot was never confirmed and may have been charged — check your fal dashboard (Requests) for a duplicate.';
        prevIntentAt = intentAt;
        emit('maybe-charged', 'Retrying a video after an unconfirmed earlier attempt.' + overrideNote);
      }
    }
    const fin = (text) => text + overrideNote;
    const clearOwnIntent = () => { if (prevIntentAt !== null) videoStore.setIntent(recKey, prevIntentAt); else videoStore.delIntent(recKey); };
    const key0 = { key, baseUrl: fc.baseUrl, model: fc.model, fetchImpl: opts.fetchImpl, requestTimeoutMs: fc.requestTimeoutMs };
    const signal = myJob.controller.signal;
    if (opts.signal) { if (opts.signal.aborted) myJob.controller.abort(); else opts.signal.addEventListener('abort', () => { try { myJob.controller.abort(); } catch (_) { /* gone */ } }, { once: true }); }
    const onProgress = (p) => { myJob.pct = p.pct; myJob.status = p.status; myJob.queuePosition = p.queuePosition; emit('progress', { id: myJob.id, pct: p.pct, status: p.status, queuePosition: p.queuePosition }); if (typeof opts.onProgress === 'function') { try { opts.onProgress(p); } catch (_) { /* never break the run */ } } };
    emit('progress', { id: myJob.id, pct: 0, status: 'STARTING', queuePosition: null });

    // ── submit (never when a request id is recorded for this very body) ──
    let task = resume ? { requestId: resume.requestId, statusUrl: resume.statusUrl, responseUrl: resume.responseUrl, cancelUrl: resume.cancelUrl } : null;
    if (!task) {
      const s = await fal.submit(input, Object.assign({}, key0, {
        signal, createTimeoutMs: fc.createTimeoutMs, timeoutMs: fc.timeoutMs,
        // persisted right before the POST leaves; FAIL CLOSED: if the intent did not reach the disk, NO request is made
        beforeCreate: () => { let ok = false; try { ok = videoStore.setIntent(recKey, Date.now()) === true; } catch (_) { ok = false; } return ok; },
        onCreated: (t) => { if (videoStore.taskReplacesIntent(recKey, Object.assign({}, t, { at: Date.now() })) === false) persistFailId = t.requestId; },
      }));
      if (!s.ok) {
        if (s.code === 'refused') { clearOwnIntent(); return (ended = no(fin('ERROR: could not record the submission — nothing was sent. Phoenix\'s safety record (session/video-tasks.json) could not be written or is full; fix that (or wait a moment if another program holds the file) and try again.'))); }
        if (s.code === 'create_timeout' || s.maybeCharged) {
          // the intent written before the POST stays: it is the hold
          emit('maybe-charged', s.error);
          return (ended = no('ERROR: ' + s.error + warn() + overrideNote));
        }
        clearOwnIntent();   // a refusal / connect error proves nothing was sent
        return (ended = no('ERROR: ' + s.error + overrideNote));
      }
      task = { requestId: s.requestId, statusUrl: s.statusUrl, responseUrl: s.responseUrl, cancelUrl: s.cancelUrl };
    }

    // ── poll -> result -> download ──
    const waitOpts = (sig, extra) => Object.assign({ key, baseUrl: fc.baseUrl, fetchImpl: opts.fetchImpl, sleep: opts.sleep, now: opts.now, pollMs: fc.pollMs, timeoutMs: fc.timeoutMs, requestTimeoutMs: fc.requestTimeoutMs, maxDownloadBytes: fc.maxDownloadBytes, downloadStallMs: fc.downloadStallMs, downloadTimeoutMs: fc.downloadTimeoutMs, onProgress, signal: sig }, extra || {});
    let r = await fal.waitAndFetch(task, waitOpts(signal));
    // a cancel / timeout / unexplained failure with a live request: ask fal to cancel it; what fal does not CONFIRM is kept (an identical retry checks it)
    if (!r.ok && !r.terminal && !r.downloadable) {
      const why = r.code === 'timeout' ? r.error.replace(/^fal video /, 'The fal video ') + ' — ' : (r.code === 'cancelled' ? 'Video cancelled — ' : r.error + ' — ');
      // a TIMEOUT sends no cancel (spec 5: same "not confirmed" handling): the request may still run - its id is kept and an identical retry checks it
      // LC2i: the same for an answer Phoenix could not read (r.keep): no cancel, the record stays, and the message (already worded by the adapter) stays true
      const c = (r.code === 'timeout' || r.keep === true) ? { confirmed: false, skipped: true } : await fal.cancel(task, key0);
      if (c.alreadyCompleted) {
        r = await fal.waitAndFetch(task, waitOpts(undefined, { timeoutMs: Math.max(60000, Number.isFinite(fc.timeoutMs) ? fc.timeoutMs : 0) }));   // it finished and is paid: fetch the clip
      } else if (c.confirmed) {
        videoStore.delTask(recKey);
        return (ended = no('ERROR: ' + why + VIDEO_CANCEL_OK + '.' + overrideNote));
      } else {
        const msg = r.keep === true ? r.error + '.' + warn() : why + (c.skipped ? 'the request may still run and be charged; Make video again on the same shot checks that job' : VIDEO_CANCEL_UNCONFIRMED) + '.' + warn();
        emit('maybe-charged', msg);
        return (ended = no('ERROR: ' + msg + overrideNote));
      }
    }
    if (!r.ok) {
      if (r.terminal) { videoStore.delTask(recKey); return (ended = no('ERROR: ' + r.error + overrideNote)); }   // fal itself ended the request: nothing is pending
      // finished and paid, only the result/download failed: the record stays, the next identical Make video downloads it again
      return (ended = no('ERROR: ' + r.error + ' — the video itself finished and is already paid; press Make video again to download it again (no second charge).' + warn() + overrideNote));
    }
    const w = writeVideoFile(r.mp4, job.shots[0].prompt);
    if (!w.ok) return (ended = no('ERROR: could not write the clip: ' + w.error + ' — the video itself finished and is already paid; fix this and press Make video again (no second charge).' + warn() + overrideNote));
    // Art. 50(2): mark the finished clip (watermark + C2PA) before it is recorded; a failing mark keeps the file (Q5)
    const marking = require('./marking');
    let marked; try { marked = marking.flagOf(await marking.markOutput(w.abs, 'video')); } catch (_) { marked = marking.flagOf(null); }
    videoStore.delTask(recKey);   // only now - the mp4 is on disk
    const rel = videoRel(w.abs);
    try {
      require('./records').appendRecord({ kind: 'video', path: w.abs, workflow: 'fal_kling3_pro_i2v', prompt: built.prompts.join(' | '), seed: null, parent: path.resolve(__dirname, job.shots[0].keyframe), category: 'storyboard', marked });
    } catch (_) { /* a failing record must never fail a generation */ }
    const url = (rel === w.abs) ? null : '/file?p=' + encodeURIComponent(rel);
    return (ended = { ok: true, path: rel, abs: w.abs, url, seconds: est.seconds, estUsd: est.usd, requestId: task.requestId, line, note: overrideNote.trim(), marked });
  } catch (e) {
    return (ended = no('ERROR: ' + ((e && e.message) || e)));
  } finally {
    videoInFlight = false;
    videoJob = null;
    emit('done', Object.assign({ id: myJob.id }, ended ? (ended.ok ? { ok: true, path: ended.path, url: ended.url, seconds: ended.seconds, estUsd: ended.estUsd, requestId: ended.requestId } : { ok: false, error: ended.error }) : { ok: false, error: 'ended without a result' }));
  }
}
// The chat tool NEVER submits (spec-owner decision, money): in any mode - Ask, Auto, MCP - it checks opt-in + key, prices the job and stops. Only the Storyboard's
// Make video button (POST /storyboard/shot/clip with the confirmed price) or POST /video/make with confirmed:true + the bound estimate submits.
async function toolMakeVideo(input, _state, cfg, _opts) {
  const fc = (cfg && cfg.video && cfg.video.fal && typeof cfg.video.fal === 'object') ? cfg.video.fal : {};
  try {
    if (fc.enabled !== true) return 'REJECTED: video uploads keyframes to fal.ai (paid) — enable it in Settings → Cloud & keys';
    if (!require('./providers/secrets').getKey('fal')) return 'REJECTED: no fal.ai API key — add it in Settings → Cloud & keys';
    const fal = require('./providers/fal-video');
    const job = input && input.job;
    const pe = fal.checkPaths(job, { outputDir: path.join(__dirname, 'output'), cwd: __dirname });
    if (pe) return 'ERROR: ' + scrubFalKey(pe);
    const est = fal.estimate(job, cfg);
    if (!est.ok) return 'ERROR: ' + scrubFalKey(est.error);
    return 'Nothing was sent — a paid video is only made from the Storyboard. Estimate: ' + est.line + ' Click "Make video" on the shot to confirm.';
  } catch (e) { return 'ERROR: ' + scrubFalKey((e && e.message) || e); }
}

async function toolDeleteBrush(input) {
  const r = require('./library-trash').trashBrush(input && input.slug);
  return r.ok ? 'Moved brush to trash' : 'ERROR: ' + r.error;
}

async function toolListPalette() {
  // spawnNode (async), not spawnSync: this runs in the single-threaded server and a sync child would
  // freeze the event loop (SSE / status / stop) for the duration of manage_palette.js (fixed 2026-08-02).
  const r = await spawnNode(path.join(__dirname, 'manage_palette.js'), ['--list'], { maxBuffer: 1024 * 1024, timeoutMs: 15000 });
  if (r.error)      return `ERROR: ${r.error.message}`;
  if (r.code !== 0) return `ERROR (exit ${r.code}): ${(r.stderr || r.stdout || '').trim()}`;
  return (r.stdout || '').trim() || '(palette empty)';
}

async function toolDeleteMaterial(input) {
  const name = input && input.name;
  if (!name) return 'ERROR: name required';
  // spawnNode (async), not spawnSync — same event-loop reason as toolListPalette (fixed 2026-08-02).
  const r = await spawnNode(path.join(__dirname, 'manage_palette.js'), ['--delete', name], { maxBuffer: 1024 * 1024, timeoutMs: 15000 });
  if (r.error)      return `ERROR: ${r.error.message}`;
  if (r.code !== 0) return `ERROR (exit ${r.code}): ${(r.stderr || r.stdout || '').trim()}`;
  return (r.stdout || '').trim() || `deleted ${name}`;
}

async function toolMakeHuman(input, _state, cfg) {
  return makeHuman(input || {}, cfg);
}

async function toolPlaceHuman(input, _state, cfg) {
  return placeHuman(input || {}, cfg);
}

async function toolAnimateHuman(input, _state, cfg) {
  return animateHuman(input || {}, cfg);
}

async function toolSequenceAnimations(input, _state, cfg) {
  return sequenceAnimations(input || {}, cfg);
}

async function toolSaveAnimation(input, _state, cfg) {
  return saveAnimation(input || {}, cfg);
}

async function toolAssignSkeleton(input, _state, cfg) {
  return customRig.assignSkeleton(input || {}, cfg);
}

async function toolSpawnRig(input, _state, cfg) {
  return customRig.spawnRig(input || {}, cfg);
}

async function toolSaveClip(input, _state, cfg) {
  return customRig.saveClip(input || {}, cfg);
}

async function toolAnimateClip(input, _state, cfg) {
  return customRig.animateClip(input || {}, cfg);
}

// Chain several of a folder's clips (or append one to what is already there). Same seam
// machinery as sequence_animations — see custom_rig.js sequenceClips().
async function toolSequenceClips(input, _state, cfg) {
  return customRig.sequenceClips(input || {}, cfg);
}

async function toolSaveMesh(input, _state, cfg) {
  return customRig.saveMesh(input || {}, cfg);
}

// "Rig ans Mesh", the two halves: prepare a bare mesh (join + optional voxel remesh), then
// bind it to the folder's skeleton with automatic weights + a measured verify. Two calls, not
// one, because the bone alignment in between is the user's — see custom_rig.js.
async function toolPrepareMesh(input, _state, cfg) {
  return customRig.prepareMesh(input || {}, cfg);
}

async function toolBindMesh(input, _state, cfg) {
  return customRig.bindMesh(input || {}, cfg);
}

// Save/spawn a finished Mixamo-rigged character ("skin"). No clip library of its own —
// the Human tab's animations/ pool already fits every mixamorig: skeleton. See characters.js.
async function toolSaveCharacter(input, _state, cfg) {
  return characterLib.saveCharacter(input || {}, cfg);
}

async function toolSpawnCharacter(input, _state, cfg) {
  return characterLib.spawnCharacter(input || {}, cfg);
}

// Text -> motion -> straight onto the character. Generation runs in ComfyUI (~230 s for
// 6 s of motion); the clip is kept in animations/ so it can be reused without paying for
// it twice. apply:false stops after generating.
// The work itself, independent of who asked for it. takeLock says whether THIS function owns the
// Blender lock for the apply step — the three callers differ, see toolHyMotion below.
async function runHyMotion(inp, cfg, takeLock, runState, cpHook) {
  // Generation runs in ComfyUI and touches no Blender.
  const gen = await generateMotion(inp, cfg);
  if (gen.error) return 'ERROR: ' + gen.error;
  // gen.note carries anything the generator had to change about the request (currently: a
  // duration clamped to the model's 12 s ceiling). Surfacing it beats letting the user wonder
  // why the clip is shorter than what they typed.
  const made = `Generated "${gen.file}" from your description — ${gen.seconds}s of generation.` +
               (gen.note ? ` Note: ${gen.note}.` : '');
  if (inp.apply === false) return made + ' Not applied (apply:false).';
  // Applying DOES touch Blender — seconds, not minutes.
  if (takeLock) await lock.acquire('applying a motion');
  try {
    // M4: an Auto run that was stopped by the brake while this job was generating must not touch the scene afterwards.
    if (runState && runState.stopped) {
      return 'Motion generated, not applied — the Auto run was stopped (' + runState.stopped.reason + ').' +
             ' The clip is kept: ' + gen.file;
    }
    // Sweep 1c: the checkpoint is taken HERE, right before Blender is touched (not before the ~4 min generation, which would
    // make a rewind discard unrelated edits made meanwhile, and would be skipped if Blender was only down at the start).
    const cpNote = typeof cpHook === 'function' ? await cpHook() : '';
    const applied = await animateHuman({ fbx: gen.file, character: inp.character }, cfg);
    return made + '\n' + applied + (cpNote || '');
  } finally {
    if (takeLock) lock.release();
  }
}

// Three callers, three different lock situations — that is what the branch below is for.
//
//   /chat    sets holdsLock:true and holds the Blender lock for the WHOLE turn. Awaiting the ~230 s
//            generation here froze Blender for four minutes (measured 2026-07-28). So the work moves
//            into a background job: the turn returns immediately, /chat's finally releases the lock,
//            and the job takes it itself only for the seconds-long apply step.
//            ⭐ This cannot reproduce the old SELF-DEADLOCK — that one happened because /chat was
//            AWAITING this call while holding the lock, so the waiter could never be resolved. A
//            detached job is not awaited by anyone: if it reaches the lock first, it simply
//            waits for a lock that WILL be released.
//            The outcome travels back via opts.onNote, because a job's return value reaches only the
//            debug log — without it the user would never learn how the four minutes ended.
//   /action  defers the lock precisely so this tool can take it late, and it broadcasts our return
//            value. Awaiting is correct there; making it a job would replace the real result with
//            "started #N" and lose it.
//   CLI      no opts at all — plain synchronous run.
async function toolHyMotion(input, _state, cfg, opts = {}) {
  const inp = input || {};

  if (opts.holdsLock && typeof opts.onNote === 'function') {
    const started = jobs.start({ kind: 'motion', label: inp.description || 'text→motion' }, async () => {
      let text;
      try {
        text = await runHyMotion(inp, cfg, true, opts.runState, opts.checkpointHook);
      } catch (e) {
        text = 'ERROR: ' + ((e && e.message) || e);
      }
      try { opts.onNote(text); } catch (_) { /* a broadcast must never break the job */ }
      return text;
    });
    if (!started.started) return started.reason;
    return 'Started text→motion as background job #' + started.id + '. It takes about four minutes — ' +
           'Blender stays usable meanwhile, and I will report here as soon as the clip is applied.';
  }

  // Fallback covers /action, the CLI, and any /chat caller without onNote: keep the old behaviour,
  // including not re-acquiring a lock the caller already holds.
  return runHyMotion(inp, cfg, !opts.holdsLock, opts.runState, opts.checkpointHook);
}

// T8-12: the image files a tool result says were written. Per line: absolute Windows or POSIX paths (spaces allowed, quoted or not)
// ending in .png|.jpg|.jpeg|.webp; kept when the file exists, is non-empty and is not older than the step (mtime >= sinceMs - 1000).
function savedRendersFrom(text, sinceMs) {
  const out = [], seen = new Set();
  const isFresh = (p) => { try { const st = fs.statSync(p); return st.isFile() && st.size > 0 && st.mtimeMs >= Number(sinceMs || 0) - 1000; } catch (_) { return false; } };
  const re = /(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]|(?<![^\s"'(\[=:,])\/)[^\r\n"'<>|*?]*?\.(?:png|jpe?g|webp)(?![\w])/gi;
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    for (const m of line.matchAll(re)) {
      const cand = m[0], tries = [cand];
      // a POSIX match may have swallowed words before the real path: try the suffixes that start at a later "/" or "X:\"
      for (const sm of cand.matchAll(/\s+(?=\/|[A-Za-z]:[\\/])/g)) tries.push(cand.slice(sm.index + sm[0].length));
      for (const c of tries) {
        if (!path.isAbsolute(c) || !isFresh(c)) continue;
        const key = path.resolve(c).toLowerCase();
        if (!seen.has(key)) { seen.add(key); out.push(c); }
        break;
      }
    }
  }
  return out;
}

// inspect_render — render the CURRENT scene and get a vision verdict, so the
// orchestrator can SEE a result instead of guessing (the gap behind blind
// "fixed ✓" claims). Non-destructive: render_check saves/restores the user's
// render settings. The render lands in output/render-check.png; server.js
// surfaces it in the Image tab (mtime-guarded broadcast, like make_human).
async function toolInspectRender(input, _state, cfg, opts) {
  const q = (input && typeof input.question === 'string' && input.question.trim())
    ? input.question.trim() : undefined;
  const outAbs = path.join(__dirname, 'output', 'render-check.png');
  const runState = (opts && opts.runState) || null;
  // T7-6: {"path": "<saved image>"} judges a file that already exists (under output/, or saved by a blender_run of this turn)
  if (input && typeof input.path === 'string' && input.path.trim()) {
    const abs = path.resolve(__dirname, input.path.trim());
    if (!/\.(png|jpe?g|webp)$/i.test(abs)) return 'inspect_render could not complete: ' + path.basename(abs) + ' is not an image (png, jpg, jpeg or webp).';
    let isFile = false; try { isFile = fs.statSync(abs).isFile(); } catch (_) {}
    if (!isFile) return 'inspect_render could not complete: ' + path.basename(abs) + ' does not exist.';
    const norm = (p) => path.resolve(p).toLowerCase();
    const real = (p) => { try { return fs.realpathSync(p).toLowerCase(); } catch (_) { return null; } };   // null = cannot resolve
    const realAbs = real(abs);
    if (!realAbs) return 'inspect_render could not complete: ' + path.basename(abs) + ' does not exist.';
    const realOut = real(path.resolve(__dirname, 'output'));
    const inOut = !!realOut && realAbs.startsWith(realOut + path.sep.toLowerCase());
    const known = Array.isArray(runState && runState.savedRenders) && runState.savedRenders.some((p) => { const r = real(p); return r !== null && r === realAbs; });
    if (!(inOut || known)) return 'inspect_render could not complete: ' + path.basename(abs) + ' is neither under output/ nor a render saved in this turn.';
    const noV = visionGuard(cfg);
    if (noV) return 'inspect_render could not complete: ' + noV;
    try {
      const r = await renderCheck.judgeFile({ claudeCli }, { imageAbs: realAbs ? fs.realpathSync(abs) : abs, question: q, cfg, visionTimeout: 150000 });
      const sr0 = runState && runState.savedRender;
      if (sr0 && [sr0.abs, sr0.shown].some((c) => c && ((real(c) || norm(c)) === realAbs || norm(c) === norm(abs)))) sr0.looked = true;
      return r.verdict + '\n\nLooked at: saved render ' + path.basename(abs);
    } catch (e) {
      return INSPECT_VISION_DOWN + ': ' + (e.message || String(e)) + ' — check the vision seat in Settings\n\nLooked at: saved render ' + path.basename(abs);
    }
  }
  const noVision = visionGuard(cfg);
  if (noVision) return 'inspect_render could not complete: ' + noVision;
  const op = await require('./levels').readOpen({cfg});
  const stageLine = require('./levels').renderStageLine(op && op.kind ? op.stage : null);
  try {
    const r = await renderCheck.checkRender({ blenderIpc, claudeCli }, { outAbs, question: q, cfg });
    return r.verdict + '\n\n(frame ' + r.frame + ')  → output/render-check.png' + (stageLine ? '\n' + stageLine : '') + '\nLooked at: EEVEE preview of the current scene, not the saved render';
  } catch (e) {
    // M6.1 Part E: the render itself worked and only the vision call failed → say so (the Blender hint would send the user
    // to the wrong place). The text deliberately does NOT start with "inspect_render could not complete": the render exists,
    // so this is neither a failure nor "no evidence" — the caller still has the image, just no verdict.
    if (e && e.visionFailed) {
      return INSPECT_VISION_DOWN + ': ' + (e.message || String(e)) + ' — check the vision seat in Settings' +
        '\n\n(frame ' + e.frame + ')  → output/render-check.png' + (stageLine ? '\n' + stageLine : '');
    }
    return 'inspect_render could not complete: ' + (e.message || String(e)) +
      ' — is Blender open with the Phoenix IPC addon enabled?';
  }
}
const INSPECT_VISION_DOWN = 'rendered, but the vision model could not look';

// ── i2i / Edit-Tab (v1.8) ─────────────────────────────────────────────────────
// Run one image-to-image edit through the i2i engine (Qwen-Image-Edit on the Bild instance for
// appearance/material/style; SAM3 on the Trellis instance for isolation). Single-shot: takes a
// reference image + an instruction, returns a NEW tile image — never mutates the reference. The
// server's /action handler parses the I2I_TILE marker and broadcasts the tile to the Edit tab.
async function toolI2iEdit(input, state, cfg, opts = {}) {
  const ref = input.image || state.lastImage;
  if (!ref) return 'ERROR: no reference image for i2i. Generate an image first with generate_image.';
  const abs = path.isAbsolute(ref) ? ref : path.join(__dirname, ref);
  if (!fs.existsSync(abs)) return 'ERROR: i2i reference image not found: ' + ref;

  const prompt = (typeof input.prompt === 'string') ? input.prompt.trim() : '';
  const wfId   = input.workflowId || undefined;   // default = active i2i workflow (qwen_edit)
  // cfg guidance is only meaningful for the edit engine; a segmenter ignores it.
  const guidance = (input.cfg != null && Number.isFinite(Number(input.cfg))) ? Number(input.cfg) : undefined;
  const seed = (input.seed != null && Number.isFinite(Number(input.seed))) ? Number(input.seed) : undefined;

  dbg.event('progress', { label: 'i2i_edit', ref: path.basename(abs), workflow: wfId || 'active', cfg: guidance });

  const r = await i2iEngine.runI2I(cfg, {
    inputImagePath: abs,
    prompt,
    workflowId: wfId,
    cfg: guidance,
    seed,
    onTick: (s) => { if (s % 15 === 0) dbg.event('progress', { label: 'i2i_edit', seconds: s }); },
  });

  // Marker line (parsed by server.js /action) + a human-readable tail. Tab-separated: path then meta JSON.
  const meta = JSON.stringify({ seed: r.seed, workflowId: r.workflowId, seconds: r.seconds, instance: r.instance, prompt });
  return `I2I_TILE ${r.outPath}\t${meta}\ni2i edit done in ${r.seconds}s (${r.workflowId}, seed ${r.seed}).`;
}

// ── generate_from_refs (v1.10 I1) ─────────────────────────────────────────────
// Generate an image from 1–2 reference images (who / where / what) plus a literal instruction, through the
// active image workflow's `reference` block (Flux Klein ≤ 2 refs · Z-Image Turbo 1 ref img2img). Returns a NEW image,
// never touches the references. /action parses the REF_TILE marker (path + meta JSON) exactly like I2I_TILE.
async function toolGenerateFromRefs(input, state, cfg, opts = {}) {
  input = input || {};
  if (!Array.isArray(input.refs)) return 'ERROR: refs must be a list of image paths';
  const abs = [];
  for (const rel of input.refs) {
    if (typeof rel !== 'string' || rel === '') return 'ERROR: image must be a path';
    const err = servable.servableImageError(__dirname, rel);
    if (err) return 'ERROR: ' + err;
    abs.push(path.resolve(__dirname, rel));
  }
  // unconditional, exactly like generate_prop: /chat runs runTurn with background:true, so an opts.background test would never fire there
  if (jobs.isRunning() && !opts.ownsJobSlot) return 'BUSY: a generation is already running — one heavy GPU job at a time; give it a moment';   // ownsJobSlot: the storyboard keyframe runs INSIDE its own jobs.start slot (V1b-3)
  // non-numeric values pass through so the engine's exact error fires (never silently replaced by a default)
  const num = (v) => (v == null || v === '') ? undefined : (Number.isFinite(Number(v)) ? Number(v) : v);
  const category = (input.category == null || input.category === '') ? undefined : input.category;
  const prompt = (typeof input.prompt === 'string') ? input.prompt : '';
  dbg.event('progress', { label: 'generate_from_refs', refs: abs.length, workflow: input.workflowId || 'active' });

  const r = await i2iEngine.runReference(cfg, {
    refs: abs, prompt,
    width: num(input.width), height: num(input.height), denoise: num(input.denoise), seed: num(input.seed),
    workflowId: input.workflowId || undefined, category,
    onTick: (s) => { if (s % 15 === 0) dbg.event('progress', { label: 'generate_from_refs', seconds: s }); },
    ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),   // M4: the storyboard keyframe's Stop / deadline
  });
  const tail = `Image from ${r.refs} reference${r.refs === 1 ? '' : 's'} done in ${r.seconds}s (${r.workflowId}, seed ${r.seed}).`;
  const meta = JSON.stringify({ seed: r.seed, workflowId: r.workflowId, seconds: r.seconds, refs: r.refs, width: r.width, height: r.height, denoise: r.denoise, sizeFrom: r.sizeFrom, category: category || null, prompt });
  return `REF_TILE ${r.outPath}\t${meta}\n${tail}`;
}

// Parse a REF_TILE result: { abs, meta, tail } or null. Shared by the chat path (here) and server.js /action (applyRefTile).
function parseRefTile(result) {
  const m = typeof result === 'string' && result.match(/^REF_TILE\s+(.+?)\t(.+?)(?:\n([\s\S]*))?$/);
  if (!m) return null;
  let meta = {};
  try { meta = JSON.parse(m[2]); } catch (_) { /* meta is best-effort */ }
  return { abs: m[1], meta, tail: (m[3] || '').trim() };
}
// The new picture becomes the current image (category from the request when given, description from the PROMPT, not the filename).
function applyRefTile(state, t) {
  state.lastImage = t.abs;
  state.lastImageDesc = (typeof t.meta.prompt === 'string' && t.meta.prompt.trim()) ? t.meta.prompt.trim().slice(0, 200) : path.basename(t.abs, path.extname(t.abs));
  if (typeof t.meta.category === 'string' && t.meta.category) state.lastImageCategory = t.meta.category;
  else if (!state.lastImageCategory) state.lastImageCategory = 'item';
}
function consumeRefTile(result, state, toolOpts) {
  const t = parseRefTile(result);
  if (!t) return result;
  applyRefTile(state, t);
  const rel = path.relative(__dirname, t.abs).split(path.sep).join('/');
  if (toolOpts && typeof toolOpts.onArtifact === 'function') { try { toolOpts.onArtifact({ slot: 'image', rel }); } catch (_) {} }
  return (t.tail || 'Reference image done.') + ' Saved: ' + rel;
}

const TOOLS = {
  generate_image: toolGenerateImage,
  i2i_edit:       toolI2iEdit,
  generate_from_refs: toolGenerateFromRefs,
  make_human:     toolMakeHuman,
  place_human:    toolPlaceHuman,
  animate_human:  toolAnimateHuman,
  sequence_animations: toolSequenceAnimations,
  save_animation: toolSaveAnimation,
  assign_skeleton: toolAssignSkeleton,
  spawn_rig:      toolSpawnRig,
  save_clip:      toolSaveClip,
  animate_clip:   toolAnimateClip,
  sequence_clips: toolSequenceClips,
  save_mesh:      toolSaveMesh,
  prepare_mesh:   toolPrepareMesh,
  bind_mesh:      toolBindMesh,
  save_character:  toolSaveCharacter,
  spawn_character: toolSpawnCharacter,
  hy_motion:      toolHyMotion,
  image_to_3d:    toolImageTo3d,
  generate_prop:  toolGenerateProp,
  blender_run:    toolBlenderRun,
  unreal_run:     toolUnrealRun,
  asset_to_unreal: toolAssetToUnreal,
  brush_to_unreal: toolBrushToUnreal,
  unreal_to_blender: toolUnrealToBlender,
  unreal_to_brush: toolUnrealToBrush,
  character_to_unreal: toolCharacterToUnreal,
  brush_preview:   toolBrushPreview,
  inspect_unreal:  toolInspectUnreal,
  list_assets:    toolListAssets,
  read_palette:   toolReadPalette,
  import_asset:   (input, state, cfg, opts) => require('./levels').withRouting(() => toolImportAsset(input, state, cfg, opts), {cfg, label: 'import ' + (input.name || input.path || 'asset')}),
  read_state:     toolReadState,
  list_brushes:   toolListBrushes,
  save_as_brush:  toolSaveAsBrush,
  use_brush:      (input, state, cfg, opts) => require('./levels').withRouting(() => toolUseBrush(input, state, cfg, opts), {cfg, label: 'use brush ' + (input.name || 'brush')}),
  apply_material: toolApplyMaterial,
  rename_asset:   toolRenameAsset,
  remesh_asset:   toolRemeshAsset,
  make_video:     toolMakeVideo,
  rename_brush:   toolRenameBrush,
  delete_asset:   toolDeleteAsset,
  delete_brush:   toolDeleteBrush,
  list_materials: toolListPalette,
  delete_material: toolDeleteMaterial,
  inspect_render: toolInspectRender,
};

// ─── Claude CLI call ──────────────────────────────────────────────────────────

// S1 T7-7: the orchestrator's chat-step timeout lives on the seat (60..1800 s), default 300 s.
function stepTimeoutMs(cfg) {
  const s = cfg && cfg.seats && cfg.seats.orchestrator && cfg.seats.orchestrator.stepTimeoutS;
  return (Number.isInteger(s) && s >= 60 && s <= 1800) ? s * 1000 : 300000;
}

function callClaude(messages, cfg, extraSystem, complete) {
  // buildSystemPrompt(), not the startup snapshot — picks up palette categories added since boot
  const base = buildSystemPrompt();
  const systemPrompt = extraSystem ? (base + '\n\n' + extraSystem) : base;
  // M2.1 injection (benchmark): opts.complete(messages, system) replaces the seat call. Absent = today's path.
  if (typeof complete === 'function') {
    return Promise.resolve(complete(messages, systemPrompt)).then(r => (r && typeof r === 'object') ? String(r.text || '') : String(r == null ? '' : r));
  }
  // Seat → provider (Claude CLI / local server / OpenAI): see providers/index.js.
  return providers.complete('orchestrator', cfg, { system: systemPrompt, messages, purpose: 'chat', timeoutMs: stepTimeoutMs(cfg) })
    .then(r => r.text, e => {
      if (e && /timed out after/i.test(String(e.message))) {
        const min = Math.max(1, Math.round(stepTimeoutMs(cfg) / 60000));
        throw new Error('The model took longer than ' + min + ' min for one step. Raise Step timeout under Settings ▸ Brains, or ask for smaller steps.');
      }
      throw e;
    });
}

// ─── Tool dispatch parser ─────────────────────────────────────────────────────

// Extract the balanced { ... } object starting at index `start` in `s`, respecting
// JSON string quoting so that braces INSIDE string values (very common in bpy code)
// do not prematurely end the object. Returns the substring incl. outer braces, or null.
function extractBalancedObject(s, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) return s.slice(start, i + 1); }
    }
  }
  return null;
}

// Escape raw control chars (newline / CR / tab) that appear INSIDE JSON string
// literals, so JSON.parse accepts payloads where the model emitted literal newlines
// instead of \n (common for multi-line code strings). No-op for well-formed JSON.
function sanitizeJsonControlChars(jsonStr) {
  let out = '', inStr = false, esc = false;
  for (let i = 0; i < jsonStr.length; i++) {
    const ch = jsonStr[i];
    if (inStr) {
      if (esc)            { out += ch; esc = false; continue; }
      if (ch === '\\')    { out += ch; esc = true;  continue; }
      if (ch === '"')     { out += ch; inStr = false; continue; }
      if (ch === '\n')    { out += '\\n'; continue; }
      if (ch === '\r')    { out += '\\r'; continue; }
      if (ch === '\t')    { out += '\\t'; continue; }
      out += ch;
    } else {
      out += ch;
      if (ch === '"') inStr = true;
    }
  }
  return out;
}

function parseToolCall(text) {
  // Strip markdown code fences Claude sometimes adds
  const clean = text.replace(/^```[\w]*\r?\n?/gm, '').replace(/^```\r?$/gm, '');
  // Locate the TOOL name + the opening brace of the INPUT object ([\r\n]+ for CRLF)
  const m = clean.match(/TOOL:\s*(\w+)\s*[\r\n]+INPUT:\s*(\{)/);
  if (!m) return null;
  const name = m[1].trim();
  const braceIdx = m.index + m[0].length - 1; // position of the opening '{'
  const objStr = extractBalancedObject(clean, braceIdx);
  if (!objStr) return { name, input: {} };
  try {
    return { name, input: JSON.parse(objStr) };
  } catch {
    // Salvage: the model may have used literal newlines inside the code string
    try {
      return { name, input: JSON.parse(sanitizeJsonControlChars(objStr)) };
    } catch {
      return { name, input: {} };
    }
  }
}

// Same extraction as parseToolCall, but it REPORTS whether the INPUT parsed (parseToolCall hides a
// JSON failure behind input:{}). → { found:false } | { found:true, ok, name, input?, why? }.
// Used by the capability probe (providers/capabilities.js).
function parseToolCallStrict(text) {
  const clean = String(text || '').replace(/^```[\w]*\r?\n?/gm, '').replace(/^```\r?$/gm, '');
  const m = clean.match(/TOOL:\s*(\w+)\s*[\r\n]+INPUT:\s*(\{)/);
  if (!m) return { found: false, ok: false, why: 'no TOOL block' };
  const name = m[1].trim();
  const objStr = extractBalancedObject(clean, m.index + m[0].length - 1);
  if (!objStr) return { found: true, ok: false, name, why: 'bad INPUT JSON' };
  try { return { found: true, ok: true, name, input: JSON.parse(objStr) }; } catch (_) {}
  try { return { found: true, ok: true, name, input: JSON.parse(sanitizeJsonControlChars(objStr)) }; } catch (_) {}
  return { found: true, ok: false, name, why: 'bad INPUT JSON' };
}

function stripToolBlock(text) {
  let out = text.replace(/```[\w]*\r?\n?/g, '').replace(/```/g, '');
  // Remove each balanced TOOL…INPUT{ … } block (quote/brace-aware, not a fragile regex).
  while (true) {
    const m = out.match(/TOOL:\s*\w+\s*[\r\n]+INPUT:\s*(\{)/);
    if (!m) break;
    const braceIdx = m.index + m[0].length - 1;
    const objStr = extractBalancedObject(out, braceIdx);
    if (!objStr) { out = out.slice(0, m.index); break; }
    out = out.slice(0, m.index) + out.slice(braceIdx + objStr.length);
  }
  return out.trim();
}

// ─── Render-vision gate ───────────────────────────────────────────────────────
// Which tool results get an automatic look at the scene. Three modes, set in
// Quick switches → Render vision (cfg.gates.vision):
//   'off'      never fires; inspect_render stays available on request
//   'focused'  the expensive/error-prone actions only (default)
//   'full'     every step that can change what the scene looks like
//
// ⚠ The gate is DELIBERATELY not a tool call. It runs as plain code after the
// action, so (a) a model that "forgot" to look cannot skip it — the protection
// is code, not a request — and (b) it does not consume the turn's
// tool budget (default 3 in Ask, 8 in Auto). Cost is one separate claude-CLI call carrying the
// image; the picture never enters the orchestrator's own context, only the verdict.
const VISION_GATE_FOCUSED = [
  'animate_human', 'sequence_animations', 'animate_clip', 'sequence_clips',
  'prepare_mesh', 'bind_mesh', 'use_brush', 'spawn_rig', 'spawn_character',
];
// generate_prop und image_to_3d stehen bewusst NICHT hier: generate_prop legt nur eine
// GLB in staging/ ab ("not yet in the Blender scene"), und image_to_3d kehrt im
// Hintergrundmodus sofort mit "🚀 Started …" zurueck, waehrend die Erzeugung noch
// minutenlang laeuft. Der Gate haette in beiden Faellen die UNVERAENDERTE Szene
// gerendert und das Urteil als Beleg fuer die Aktion ausgegeben — also genau die
// Sorte Falschaussage, gegen die er gebaut wurde.
const VISION_GATE_FULL = VISION_GATE_FOCUSED.concat([
  'make_human', 'place_human', 'import_asset', 'apply_material', 'blender_run',
]);

// v1.9 M6.1: tools that change the open Blender scene but are NOT in VISION_GATE_FULL. execToolStep takes the M5 checkpoint
// first for them — in a CHAT turn (label <tool>) and over MCP (POST /mcp/call also sets toolOpts.forceCheckpoint; label
// mcp_<tool>), so both doors cover the same tools. The render-vision gate is NOT widened by this list. The one place this
// list lives (server.js imports it).
//   hy_motion: ends in the scene (applied animation) · brush_to_unreal / unreal_to_blender / unreal_to_brush /
//   character_to_unreal: each may add, remove or unhide objects in the open scene · brush_preview: places the brush into
//   the scene to export it (a failed export leaves the objects there).
//   image_to_3d is deliberately NOT here (Amendment 2 B4): pipeline.runImportStage takes the checkpoint right before the
//   import, as in chat — a checkpoint before the minutes-long mesh stage would be taken too early and for nothing when a
//   mesh gate stops the run.
// B1: a FORCED checkpoint (only this path, never the VISION_GATE_FULL path) pings Blender first (<= 3 s); no answer = nothing
// in Blender to lose = skip silently. hy_motion apply:false and unreal_to_blender export_only:true never touch the scene.
const MCP_FORCE_CHECKPOINT = [
  'hy_motion', 'brush_preview',
  'brush_to_unreal', 'unreal_to_blender', 'unreal_to_brush', 'character_to_unreal',
];

// Sweep 1c: the forced-checkpoint tools whose Blender work can start late or not at all — they take their checkpoint themselves via
// opts.checkpointHook (see execToolStep). character_to_unreal is NOT here: its first action is the Blender export.
const DEFERRED_FORCED = ['hy_motion', 'brush_preview', 'brush_to_unreal', 'unreal_to_blender', 'unreal_to_brush'];

// One forced checkpoint (B1: ping Blender first, <= 3 s; no answer = nothing to lose = skip with ONE neutral line). Returns the line to
// append to the tool result, or ''. Respects checkpoints.enabled. ctx = { label, turn, history }.
async function takeForcedCheckpoint(name, cfg, ctx) {
  if (!checkpoints.settings(cfg).enabled) return '';
  let probe = 'unreachable';
  try { probe = await blenderIpc.probeBlender(cfg, 3000); } catch (_) { probe = 'unreachable'; }
  if (probe === 'busy') return '\n(no checkpoint — Blender is busy with another command)';   // F6.2
  if (probe !== 'reachable') return '\n(no checkpoint — Blender did not answer within 3 s)';
  const cp = await checkpoints.take(ctx.label || name, { cfg, turn: ctx.turn, history: ctx.history });
  if (cp && cp.ok === false) return '\n⚠ checkpoint failed before ' + name + ': ' + cp.error + ' — this step cannot be rewound.';
  return '';
}

// Ein Werkzeug meldet Misserfolg (oder "faengt gerade erst an") in mehr Formen als ein
// blosses "ERROR". Wer hier eine Form vergisst, laesst den Gate eine Szene beurteilen,
// die die Aktion nie angefasst hat — und verkauft das Ergebnis als Beweis.
// Gemessen an den echten Rueckgaben: BLENDER_ERROR (toolBlenderRun), "Pipeline failed"
// (generate_prop), "⚠️ Can't generate yet" (fehlende Modelle), "🚀 Started …"
// (Hintergrundjob laeuft noch), "inspect_render could not complete".
function toolResultIsNoEvidence(result) {
  if (typeof result !== 'string') return false;
  return /^(ERROR|PYTHON_ERROR|BLENDER_ERROR|REJECTED|Pipeline failed|inspect_render could not complete)/.test(result)
      || result.startsWith('⚠️')
      || result.startsWith('🚀');
}

// MCP (v1.9 M6): did the tool FAIL? The same failure shapes as toolResultIsNoEvidence (a "🚀 Started …" is not a failure)
// plus BUSY (generate_prop while a job runs). The server returns it as `failed`; the MCP client turns it into isError.
function toolResultFailed(result) {
  if (typeof result !== 'string') return false;
  // Sweep 2 G7: every tool-specific <NAME>_ERROR prefix counts (UNREAL_ERROR, BRUSH_PREVIEW_ERROR, BRUSH_TO_UNREAL_ERROR, UNREAL_TO_BLENDER_ERROR,
  // UNREAL_TO_BRUSH_ERROR, CHARACTER_TO_UNREAL_ERROR, INSPECT_UNREAL_ERROR, PYTHON_ERROR, BLENDER_ERROR …), not just a hand-kept list
  return /^(([A-Z][A-Z0-9]*_)*ERROR\b|REJECTED|BUSY|Pipeline failed|inspect_render could not complete)/.test(result)
      || result.startsWith('⚠️');
}

// Which model actually LOOKS at the render. This is a JUDGE, not an orchestrator —
// it is the only thing in Phoenix that can contradict a "fixed ✓" claim. It therefore
// gets its OWN seat: before this, render_check took cfg.seats.orchestrator.model, so
// swapping the orchestrator for speed or cost silently swapped the judge with it (found
// 2026-07-25 while wiring the gate). Falls back to the orchestrator only when no vision
// seat is configured, so an old config keeps working unchanged.
function visionModel(cfg) {
  return providers.resolveSeat('vision', cfg).model;
}

// Why the vision seat cannot judge right now (message to report instead of calling it), else null (v1.9 M3):
// Claude → fine · ChatGPT plan → no image path · local/OpenAI → only after its vision test passed.
function visionGuard(cfg) {
  return renderCheck.visionSeatProblem(cfg);
}

let _visionModeWarned = false;
function visionGateMode(cfg) {
  const v = cfg && cfg.gates && cfg.gates.vision;
  if (v === 'off' || v === 'focused' || v === 'full') return v;
  // Die Route /config prueft den Wert, eine handgeschriebene Config nicht. Und der
  // Rueckfall geht Richtung "an" — ein Tippfehler kostet also Renders und Vision-Calls,
  // statt folgenlos zu bleiben. Deshalb einmal laut sagen, was passiert ist.
  if (v !== undefined && !_visionModeWarned) {
    _visionModeWarned = true;
    console.warn('  ⚠ gates.vision = ' + JSON.stringify(v) + ' is not one of off|focused|full — using "focused".');
  }
  return 'focused';
}

function visionGateFires(cfg, toolName) {
  const mode = visionGateMode(cfg);
  if (mode === 'off') return false;
  if (toolName === 'inspect_render') return false;   // it just looked — don't render twice
  return (mode === 'full' ? VISION_GATE_FULL : VISION_GATE_FOCUSED).includes(toolName);
}

// ─── Agentic turn ─────────────────────────────────────────────────────────────

const TOOL_RESULT_NUDGE = "If this answers the user's question, reply in plain text now. Only emit another TOOL block if a follow-up action is strictly required.";

// Capability gate (v1.9 M2): a seat whose tool test FAILED must not run. No stored result (null =
// untested, e.g. a v1.8.1 config) runs as before. → null | { fail:true, forced:bool }
function seatToolFailure(seatName, cfg) {
  try {
    const seat = providers.resolveSeat(seatName, cfg);
    const caps = capabilities.getCaps(seat);
    if (caps && caps.tools === 'fail') return { fail: true, forced: !!caps.forced };
    // M2.1: a LOCAL orchestrator that passed the format test but failed the competence benchmark must not run
    // either (an unavailable / never-run benchmark is not a failure). Cloud and CLI seats are only graded.
    if (seatName === 'orchestrator' && caps && seat.provider === 'openai-compat' && seat.kind === 'local') {
      const v = require('./bench/bench').benchVerdict(caps.bench);   // old-shape / unavailable / never run = not a failure here
      if (v.state === 'fail') return { fail: true, forced: false, bench: v };
    }
    return null;
  } catch (_) { return null; }
}

// ─── Run mode (v1.9 M4: Ask / Auto) ───────────────────────────────────────────
// One switch per run. Ask = today (the three gates stop and wait, small tool budget). Auto = run to the end:
// the prompt/image/mesh gates are switched off for THIS run only and the budget is maxToolCallsAuto.
// Pure: the user's cfg is never mutated — Auto works on a shallow copy, Ask returns cfg itself.
// ⚠ The render-vision gate (gates.vision) is deliberately left untouched — Auto never switches it off.
const toolBudgetOf = (v, dflt) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 50) ? v : dflt;
function runConfig(cfg, mode) {
  const orch = (cfg && cfg.seats && cfg.seats.orchestrator) || {};
  const cfgMode = cfg && cfg.gates && cfg.gates.mode;
  const m = (mode === 'ask' || mode === 'auto') ? mode : ((cfgMode === 'ask' || cfgMode === 'auto') ? cfgMode : 'ask');
  let cfgRun = cfg, budget;
  if (m === 'auto') {
    cfgRun = Object.assign({}, cfg, { gates: Object.assign({}, cfg && cfg.gates, { prompt: false, image: false, mesh: false }) });
    budget = toolBudgetOf(orch.maxToolCallsAuto, MAX_TOOL_CALLS_AUTO);
  } else {
    budget = toolBudgetOf(orch.maxToolCalls, MAX_TOOL_CALLS);
  }
  return { cfg: cfgRun, mode: m, budget, visionOff: visionGateMode(cfgRun) === 'off' };
}

// Clear reading of a render-gate verdict (Amendment 1): markdown stripped, ALL lines searched.
// any FAIL -> 'fail'; else any PASS -> 'pass'; else 'none'.
function verdictOf(text) {
  const t = String(text == null ? '' : text).replace(/[*_`]/g, '');
  const hits = [...t.matchAll(/VERDICT\s*[:\-–—]?\s*(PASS|FAIL)/gi)].map(m => m[1].toUpperCase());
  if (hits.includes('FAIL')) return 'fail';
  return hits.includes('PASS') ? 'pass' : 'none';
}

// Auto's brake: does this render-gate result mean "the check did not confirm the last step"? -> reason | null.
// Auto continues ONLY on a clear PASS; UNVERIFIED (prefix), FAIL, no verdict at all, empty -> stop.
function autoStopReason(verdict) {
  const v = String(verdict == null ? '' : verdict);
  if (v.trimStart().startsWith('⚠ UNVERIFIED')) return 'the vision model could not prove it saw the render';
  const k = verdictOf(v);
  if (k === 'fail') return 'the check says the result is not correct';
  if (k === 'none') return 'the check gave no clear verdict';
  return null;
}

// The vision gate's question. With the user's request of this turn the judge can also catch "not what was asked"
// (live test 07.10.: it only got the tool name, so a clearly wrong scene passed). Empty request → the old question.
function gateQuestion(userInput, toolName) {
  let req = userInput == null ? '' : String(userInput).replace(/\s+/g, ' ').trim();
  { const cps = Array.from(req); if (cps.length > 500) req = cps.slice(0, 500).join('') + '…'; }   // by code points: never split a surrogate pair
  if (!req) {
    return 'The action just performed was: ' + toolName +
           '. Does the scene look correct and undamaged after it? Answer with ' +
           "'VERDICT: PASS' or 'VERDICT: FAIL' on the first line, then one short sentence. FAIL only if something is visibly " +
           'broken or the action clearly did not happen.';
  }
  return 'The user asked: "' + req + '"\nThe step just performed was: ' + toolName + '.\n' +
         "Answer with 'VERDICT: PASS' or 'VERDICT: FAIL' on the first line, then one short sentence. FAIL if something is " +
         'visibly broken, if the scene clearly contradicts what the user asked, or if the action clearly did not happen. ' +
         'A step that is only one part of a longer request is not a FAIL just because the rest is still missing.';
}

// ─── One tool, executed + checked (shared by runTurn and the MCP route; v1.9 M6 Part A) ───────────────────
// The two halves of runTurn's per-tool block, moved here unchanged: execToolStep = M5 checkpoint → tool;
// gateStep = the render-vision gate and the artifact broadcasts. Both read the test seams from toolOpts
// (toolOpts is runTurn's opts + runState, so complete / tools / noVisionGate / onArtifact are all there).
const GENERATION_TOOLS = new Set(['generate_image', 'generate_prop', 'image_to_3d', 'hy_motion', 'i2i_edit', 'generate_from_refs']);
// A generation inside a turn says so on the lock (the busy refusals tell a generation from any other holder) for as long as the tool runs.
// Only the owner of the lock may relabel it (toolOpts.holdsLock); the turn's own label is back in the finally. Chat (runTurn) and MCP (runOneTool) both come through here.
async function execToolStep(name, input, fn, ctx) {
  const relabel = !!(ctx.toolOpts && ctx.toolOpts.holdsLock && GENERATION_TOOLS.has(name)), heldAs = relabel ? lock.holder() : null;
  if (relabel) lock.relabel(lock.GENERATION);
  try { return await execToolStepInner(name, input, fn, ctx); } finally { if (relabel) lock.relabel(heldAs); }
}
async function execToolStepInner(name, input, fn, { state, cfg, turnNo, history, toolOpts }) {
  // M5: a scene-changing tool gets a checkpoint of the open Blender file FIRST — before EVERY VISION_GATE_FULL tool, unless
  // checkpoints.enabled is false or a test seam is set: opts.complete (the benchmark; its headless Blender is throw-away)
  // or opts.tools (an injected tool map). A wrapper around a listed tool still checkpoints.
  // A broken checkpoint never blocks the tool; it adds one visible line.
  const complete = typeof toolOpts.complete === 'function', opts = toolOpts;
  let callOpts = toolOpts, cpWarn = '';
  // Under a test seam no checkpoint is taken here — and none may be taken by a nested runImportStage either
  // (an injected map holding the real import_asset): tell the tool path it is "already checkpointed".
  // M6.1: the scene-changing tools that are NOT in VISION_GATE_FULL (MCP_FORCE_CHECKPOINT) get the same forced checkpoint
  // (B1 ping first, skip silently when Blender does not answer) in a chat turn and over MCP (which also sets
  // toolOpts.forceCheckpoint). Sweep 1b: chat used to skip them.
  const forcedOnly = !VISION_GATE_FULL.includes(name) && (toolOpts.forceCheckpoint === true || MCP_FORCE_CHECKPOINT.includes(name));
  const noSceneTouch = forcedOnly && ((name === 'hy_motion' && input && input.apply === false) ||
                                      (name === 'unreal_to_blender' && input && input.export_only === true));
  const cpTool = VISION_GATE_FULL.includes(name) || (forcedOnly && !noSceneTouch);
  if ((complete || opts.tools) && cpTool) callOpts = Object.assign({}, toolOpts, { checkpointed: true });
  // Sweep 1c — a forced checkpoint is taken right where Blender is actually touched, not at the start of the step. For the tools in
  // DEFERRED_FORCED the tool receives opts.checkpointHook and calls it immediately before its Blender work (hy_motion: before the apply,
  // after the ~4 min generation; brush tools: only when Blender really runs, not on a cache hit). The hook is idempotent and returns the
  // neutral/warning line (or ''), which the tool appends to its result. No second checkpoint is taken here for these.
  if (!complete && !opts.tools && forcedOnly && cpTool && DEFERRED_FORCED.includes(name)) {
    if (checkpoints.settings(cfg).enabled) {
      let hooked = null;
      callOpts = Object.assign({}, toolOpts, { checkpointed: true, checkpointHook: () => (hooked || (hooked = takeForcedCheckpoint(name, cfg, { label: toolOpts.checkpointLabel || name, turn: turnNo, history }))) });
    } else callOpts = Object.assign({}, toolOpts, { checkpointed: true });
  } else if (!complete && !opts.tools && forcedOnly && cpTool && checkpoints.settings(cfg).enabled) {
    // character_to_unreal: Blender is the first thing it does, so the checkpoint up front IS where Blender is touched.
    const note = await takeForcedCheckpoint(name, cfg, { label: toolOpts.checkpointLabel || name, turn: turnNo, history });
    callOpts = Object.assign({}, toolOpts, { checkpointed: true });
    if (note) cpWarn = note;
  } else if (!complete && !opts.tools && cpTool && !forcedOnly && checkpoints.settings(cfg).enabled) {
    const cp = await checkpoints.take(toolOpts.checkpointLabel || name, { cfg, turn: turnNo, history });
    callOpts = Object.assign({}, toolOpts, { checkpointed: true });   // import_asset → runImportStage: not twice
    if (cp && cp.ok === false) cpWarn = '\n⚠ checkpoint failed before ' + name + ': ' + cp.error + ' — this step cannot be rewound.';
  }
  let toolResult;
  try {
    toolResult = await fn(input, state, cfg, callOpts);
  } catch (e) {
    toolResult = `ERROR: ${e.message}`;
  }
  if (cpWarn) toolResult = (typeof toolResult === 'string' ? toolResult : String(toolResult)) + cpWarn;
  return toolResult;
}

async function gateStep(name, toolResult, { cfg, userInput, toolOpts, toolStart }) {
  const noEvidence = toolResultIsNoEvidence(toolResult);
  const RENDER_CHECK_REL = 'output/render-check.png';
  const renderCheckAbs = path.join(__dirname, 'output', 'render-check.png');

  // Zeigt den Render nur, wenn er von DIESEM Aufruf stammt. Ohne die Prüfung wirft
  // ein fehlgeschlagener Lauf das ALTE Bild in den Image-Tab, als wäre es das neue —
  // die /action-Route hat diese Wache schon immer, dem Chat-Pfad fehlte sie.
  const broadcastIfFresh = (since) => {
    if (typeof toolOpts.onArtifact !== 'function') return;
    try {
      if (fs.statSync(renderCheckAbs).mtimeMs >= since - 1000) {
        // source:'inspect' — a diagnostic render must NOT become the i2i edit reference (F3). Covers
        // the automatic vision gate too, which shows its render through this same helper.
        toolOpts.onArtifact({ slot: 'image', source: 'inspect', rel: RENDER_CHECK_REL });
        return true;
      }
    } catch (_) { /* keine Datei = nichts zu zeigen */ }
    return false;
  };

  let gateNote = '';
  let stopReason = null, verdict = null;   // Auto only: the gate did not confirm the step → the run stops after this tool
  const gateOff = !!toolOpts.noVisionGate;
  if (!gateOff && !noEvidence && visionGateFires(cfg, name) && visionGuard(cfg)) {
    gateNote = '\n\nRENDER GATE: could not look at the scene (' + visionGuard(cfg) +
               '). Do not assume the result is fine — tell the user you could not verify it visually.';
    stopReason = 'the render check could not look: ' + visionGuard(cfg);
    verdict = 'none';
  } else if (!gateOff && !noEvidence && visionGateFires(cfg, name)) {
    const gateOpen = await require('./levels').readOpen({cfg});
    const gateStageLine = require('./levels').renderStageLine(gateOpen && gateOpen.kind ? gateOpen.stage : null);
    const gateStart = Date.now();
    dbg.event('progress', { label: 'vision-gate', name, phase: 'start' });
    try {
      const r = await renderCheck.checkRender({ blenderIpc, claudeCli }, {
        outAbs: renderCheckAbs, cfg,
        // Eigene, KURZE Frist: der Standardwert von render_check ist 600 s, und der
        // Chat-Turn hält währenddessen das globale Lock — ein hängendes Blender würde
        // Phoenix sonst minutenlang auf 409-busy nageln. Ein Blick, der zwei Minuten
        // braucht, ist ohnehin ein gescheiterter Blick.
        timeoutMs: 120000, visionTimeout: 120000,
        question: gateQuestion(userInput, name),
      });
      gateNote = '\n\nRENDER GATE (automatic — the render was taken FOR you, you did not call it):\n' +
                 r.verdict + '\n(frame ' + r.frame + ')  → ' + RENDER_CHECK_REL + '\n' +
                 'This is evidence about the CURRENT scene. Do NOT claim a visual result the render contradicts.';
      if (gateStageLine) gateNote += '\n' + require('./levels').renderStageLine(gateOpen.stage);
      broadcastIfFresh(gateStart);
      stopReason = autoStopReason(r.verdict);
      verdict = verdictOf(r.verdict);
      dbg.event('progress', { label: 'vision-gate', name, phase: 'done' });
    } catch (e) {
      gateNote = '\n\nRENDER GATE: could not look at the scene (' + (e.message || String(e)) +
                 '). Do not assume the result is fine — tell the user you could not verify it visually.';
      if (e && e.visionFailed && gateStageLine) gateNote += '\n' + gateStageLine;
      verdict = 'none';
      stopReason = 'the render check could not look: ' + (e.message || String(e));
      dbg.event('progress', { label: 'vision-gate', name, phase: 'error' });
    }
  }
  // T8-12: a blender_run that saved a render shows THAT file (the last one found), not the scene preview.
  if (!noEvidence && name === 'blender_run') {
    try {
      const found = savedRendersFrom(toolResult, toolStart);
      if (found.length) {
        const rs = toolOpts.runState;
        if (rs && typeof rs === 'object') {
          if (!Array.isArray(rs.savedRenders)) rs.savedRenders = [];
          for (const f of found) if (!rs.savedRenders.includes(f)) rs.savedRenders.push(f);
        }
        const abs = found[found.length - 1], outRoot = path.resolve(__dirname, 'output') + path.sep;
        let shown = null;
        if (path.resolve(abs).toLowerCase().startsWith(outRoot.toLowerCase())) shown = abs;
        else {
          try {
            const dir = process.env.PHOENIX_RENDERS_DIR || path.join(__dirname, 'output', 'renders');
            fs.mkdirSync(dir, { recursive: true });
            shown = path.join(dir, Date.now() + '_' + path.basename(abs));
            fs.copyFileSync(abs, shown);
          } catch (_) { shown = null; }   // a copy failure adds nothing and never fails the step
        }
        if (shown) {
          const inTree = path.resolve(shown).toLowerCase().startsWith((path.resolve(__dirname) + path.sep).toLowerCase());
          const rel = (inTree ? path.relative(__dirname, shown) : shown).replace(/\\/g, '/');
          if (typeof toolOpts.onArtifact === 'function') toolOpts.onArtifact({ slot: 'image', source: 'inspect', rel });
          if (rs && typeof rs === 'object') {
            rs.savedRender = { abs, shown, name: path.basename(abs), rel, looked: false };
            if (!rs.savedRenders.includes(shown)) rs.savedRenders.push(shown);
          }
        }
      }
    } catch (_) { /* the saved-render step never fails the tool step */ }
  }
  // A model-invoked inspect_render belongs in the Image tab too. The /action route
  // broadcast it, the chat path never did — which is why the render stayed invisible
  // even though it had been taken (live-test finding 2026-07-25).
  // Finding 6: this preview now sits on top of a saved render; any later image clears the mark (runTurn wraps onArtifact).
  if (!noEvidence && name === 'inspect_render' && broadcastIfFresh(toolStart) && toolOpts.runState) toolOpts.runState.previewOnTop = true;
  // Same for the Unreal render — a picture nobody sees is a claim, not evidence. Its own file,
  // so the freshness check cannot pass off a stale Blender render as the Unreal one.
  if (!noEvidence && name === 'inspect_unreal') {
    const UNREAL_CHECK_REL = 'output/unreal-check.png';
    if (typeof toolOpts.onArtifact === 'function') {
      try {
        if (fs.statSync(path.join(__dirname, UNREAL_CHECK_REL)).mtimeMs >= toolStart - 1000) {
          toolOpts.onArtifact({ slot: 'image', source: 'inspect', rel: UNREAL_CHECK_REL });   // not an i2i reference (F3)
        }
      } catch (_) { /* vision off or nothing written — nothing to show */ }
    }
  }
  return { gateNote, stopReason, verdict, rendered: verdict !== null };
}

// v1.9 M6: ONE tool, the way a chat turn runs it (M5 checkpoint → tool → render-vision gate with the request in the
// question), without the orchestrator LLM. Used by POST /mcp/call with runConfig(cfg, 'auto').cfg. The caller owns the
// lock. → { result, gateNote, verdict: 'pass'|'fail'|'none'|null (null = no gate ran), stopReason, rendered }
async function runOneTool(name, input, { state, cfg, turnNo, history, userInput, toolOpts }) {
  const opts = Object.assign({ runState: { stopped: null } }, toolOpts || {});
  const toolMap = (opts.tools && typeof opts.tools === 'object') ? opts.tools : TOOLS;
  const fn = Object.prototype.hasOwnProperty.call(toolMap, name) ? toolMap[name] : undefined;
  const toolStart = Date.now();
  dbg.event('progress', { label: 'tool', name, phase: 'start' });
  dbg.tool(name, 'call', input);
  const toolResult = fn
    ? await execToolStep(name, input, fn, { state, cfg, turnNo, history, toolOpts: opts })
    : `ERROR: unknown tool "${name}"`;
  dbg.tool(name, 'result', toolResult);
  if (typeof toolResult === 'string' && (toolResult.startsWith('PYTHON_ERROR') || toolResult.startsWith('ERROR'))) dbg.pyerr(toolResult);
  dbg.event('progress', { label: 'tool', name, phase: 'done' });
  const g = await gateStep(name, toolResult, { cfg, userInput, toolOpts: opts, toolStart });
  let verdict = g.verdict, stopReason = g.stopReason;
  // A gate that could not PROVE it saw the render (stopReason) must not read as PASS (tester A1): UNVERIFIED is its own state.
  if (g.stopReason && verdict === 'pass') verdict = 'unverified';
  // inspect_render IS the render check: its headline is its own verdict, not "not run" (A7).
  if (name === 'inspect_render' && verdict === null && !toolResultIsNoEvidence(toolResult)) {
    verdict = verdictOf(toolResult);
    stopReason = autoStopReason(toolResult);
    if (/^\s*⚠ UNVERIFIED/.test(String(toolResult))) verdict = 'unverified';
    // M6.1 Part E: rendered fine, the vision call failed → NO VERDICT with the real reason (not "gave no clear verdict").
    if (String(toolResult).startsWith(INSPECT_VISION_DOWN)) { verdict = 'none'; stopReason = String(toolResult).split('\n')[0]; }
  }
  return { result: toolResult, gateNote: g.gateNote, verdict, stopReason, rendered: g.rendered };
}

// ─── Tool-step lines (v1.10 A1): what a turn did, kept in history so the next turn knows ───
function _cutStr(s, n) { s = String(s); return s.length > n ? s.slice(0, n) + '…' : s; }
function _sortCut(v) {
  if (typeof v === 'string') return _cutStr(v, 60);
  if (Array.isArray(v)) return v.map(_sortCut);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v).sort()) o[k] = _sortCut(v[k]); return o; }
  return v;
}
function toolStepLine(name, input, result) {
  try {
    let digest, cap = 160;
    if (name === 'blender_run' && input && typeof input === 'object' && typeof input.code === 'string') {
      // B1: the string literals (object/material names) first, then the first 2 code lines
      const names = [];
      for (const m of input.code.matchAll(/"([^"\r\n]*)"|'([^'\r\n]*)'/g)) {
        const lit = m[1] !== undefined ? m[1] : m[2];
        if (lit && !names.includes(lit)) names.push(lit);
        if (names.length >= 8) break;
      }
      const codeLines = input.code.split(/\r?\n/).map(l => l.trim())
        .filter(l => l && !/^(import\s|from\s+\S+\s+import\s)/.test(l)).slice(0, 2).join('; ');
      digest = (names.length ? 'names: ' + names.map(n => _cutStr(n, 30)).join(', ') + (codeLines ? ' · ' : '') : '') + codeLines;
      cap = 200;
    } else if (input && typeof input === 'object') {
      digest = JSON.stringify(_sortCut(input));
    } else {
      digest = String(input);
    }
    digest = _cutStr(String(digest).replace(/\r?\n/g, ' '), cap);
    const res = (typeof result === 'string') ? result : String(result);
    const lines = res.split(/\r?\n/);
    let mark;
    if (res.startsWith('ERROR') || res.startsWith('PYTHON_ERROR')) {
      mark = '✗ ' + _cutStr(lines[0], 80);
    } else {
      const first = (lines.find(l => l.trim()) || '').trim();
      mark = '✓' + (first && first !== 'ok' ? ' = ' + _cutStr(first, 80) : '');
    }
    return '→ ' + name + ': ' + digest + ' ' + mark;
  } catch (e) {
    return '→ ' + String(name) + ': (unreadable) ✓';
  }
}

// Post-turn persistence (server + CLI share it): the stored assistant content is the last assistant message, as before;
// the tool-step lines ride beside it in `steps` (the UI shows content only).
function persistTurn(history, userText, result, turnNo) {
  history.push({ role: 'user', content: userText, turn: turnNo });
  const msgs = (result && result.messages) || [];
  const lastAssistant = msgs.findLast(m => m.role === 'assistant');
  if (lastAssistant) {
    const entry = { role: 'assistant', content: lastAssistant._orig !== undefined ? lastAssistant._orig : lastAssistant.content, turn: turnNo };
    if (result && Array.isArray(result.steps) && result.steps.length) entry.steps = result.steps;
    history.push(entry);
  }
  return history;
}

// ─── A2: history window sized in tokens per seat ────────────────────────────────
// estTokens: deliberately pessimistic (code/JSON tokenize worse than prose).
function estTokens(text) { return Math.ceil(String(text == null ? '' : text).length / 3); }

const _seatCtxCache = new Map();   // url + model -> { v, until } (until = Infinity for a hit)
function _clearSeatContextCache() { _seatCtxCache.clear(); }

// The context size of a seat as an integer, or null when unknown. Never throws.
// seat = a seat name ('orchestrator') or an already resolved seat; deps = { fetch, now } seams (default: global fetch / Date.now).
async function seatContext(seat, cfg, deps) {
  try {
    deps = deps || {};
    const fetchFn = typeof deps.fetch === 'function' ? deps.fetch : (typeof fetch === 'function' ? fetch : null);
    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    const name = (typeof seat === 'string') ? seat : (seat && seat.name) || 'orchestrator';
    const own = cfg && cfg.seats && cfg.seats[name];
    const ov = own && own.contextTokens;
    if (Number.isInteger(ov) && ov >= 2048) return ov;
    let rs;
    try { rs = (seat && typeof seat === 'object' && seat.provider) ? seat : providers.resolveSeat(name, cfg); } catch (_) { return null; }
    if (rs.provider === 'claude-cli' || rs.provider === 'codex-cli') return 200000;
    if (rs.provider !== 'openai-compat' || rs.kind === 'cloud' || rs.apiKeyRef || !rs.url || !fetchFn) return null;
    const key = rs.url + '\n' + rs.model;
    const hit = _seatCtxCache.get(key);
    if (hit && now() < hit.until) return hit.v;
    let origin;
    try { origin = new URL(rs.url).origin; } catch (_) { return null; }
    const probe = async (url, pick) => {
      let timer;
      try {
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        const timeout = new Promise((_, rej) => { timer = setTimeout(() => { try { ac && ac.abort(); } catch (_) {} rej(new Error('timeout')); }, 3000); });
        const call = (async () => {
          const r = await fetchFn(url, ac ? { signal: ac.signal } : {});
          if (!r || !r.ok) return null;
          const n = pick(await r.json());
          return (Number.isInteger(n) && n > 0) ? n : null;
        })();
        call.catch(() => {});
        return await Promise.race([call, timeout]);
      } catch (_) { return null; }
      finally { clearTimeout(timer); }
    };
    // A2b: a llama.cpp ROUTER answers a bare /props with role "router" and n_ctx 0 (no model chosen) -> that is "no answer", never a limit of 0.
    // So ask for the loaded model's own props first; a plain llama-server ignores the unknown ?model= parameter.
    const pickCtx = j => j && j.default_generation_settings && j.default_generation_settings.n_ctx;
    let n = await probe(origin + '/props?model=' + encodeURIComponent(rs.model), pickCtx);
    if (n === null) n = await probe(origin + '/props', pickCtx);
    if (n === null) n = await probe(origin + '/api/v0/models/' + encodeURIComponent(rs.model), j => j && j.loaded_context_length);
    _seatCtxCache.set(key, { v: n, until: n === null ? now() + 60000 : Infinity });
    return n;
  } catch (_) { return null; }
}

async function runTurn(userInput, history, state, cfg, opts = {}) {
  const blenderOnly = !!opts.blenderOnly;
  const allowedTools = blenderOnly ? BLENDER_ONLY_TOOLS : null;
  // M2.1 injection seams (benchmark): opts.complete / opts.tools / opts.systemSuffix / opts.noVisionGate.
  // All absent = exactly the normal path.
  const extraSystem  = [blenderOnly ? BLENDER_ONLY_SYSTEM : '', opts.systemSuffix || ''].filter(Boolean).join('\n\n');
  const toolMap      = (opts.tools && typeof opts.tools === 'object') ? opts.tools : TOOLS;
  const complete     = typeof opts.complete === 'function' ? opts.complete : null;
  // M4: from here on EVERY use of the config inside the turn is run.cfg (Auto = gates off on a copy). The benchmark
  // (opts.complete) is always Ask with budget 3 — its scores must not move with a user setting.
  const run = runConfig(cfg, complete ? 'ask' : opts.mode);
  const steps = [];   // A1: one line per executed tool step, returned on every result
  let ctxInfo = { used: 0, limit: null, exchanges: 0 };   // A2: meter data, filled once the window is built
  const withMode = (o) => Object.assign(o, { mode: run.mode, steps: steps.slice(), context: Object.assign({}, ctxInfo) });   // every result reports the mode it ran as
  run.stopped = null;   // set when an Auto run is stopped by the brake; detached jobs read it (phase C)
  const toolOpts = Object.assign({}, opts, { runState: run });
  if (typeof opts.onArtifact === 'function') toolOpts.onArtifact = (art) => { if (art && (!art.slot || art.slot === 'image')) run.previewOnTop = false; return opts.onArtifact(art); };
  const toolBudget = complete ? MAX_TOOL_CALLS : run.budget;
  cfg = run.cfg;
  const historyMessages = (cfg.seats && cfg.seats.orchestrator && cfg.seats.orchestrator.historyMessages) || 3;
  // M5: history entries may carry a `turn` field — only role/content ever reach the model.
  // A1: an assistant entry with `steps` carries its tool-step lines to the model; `_orig` (non-enumerable) keeps the stored text.
  const toModelMsg = (m) => {
    if (m.role === 'assistant' && Array.isArray(m.steps) && m.steps.length) {
      const o = { role: m.role, content: m.content + '\n\n[tool steps in that turn]\n' + m.steps.join('\n') };
      Object.defineProperty(o, '_orig', { value: m.content });
      return o;
    }
    return { role: m.role, content: m.content };
  };
  // A2: group entries into exchanges (a user entry + the assistant entry that follows it).
  const groupExchanges = (entries) => {
    const groups = [];
    for (const m of entries) {
      const g = groups[groups.length - 1];
      if (m.role === 'assistant' && g && g.length === 1 && g[0].role === 'user') g.push(m);
      else groups.push([m]);
    }
    return groups;
  };
  const sysText = buildSystemPrompt() + (extraSystem ? '\n\n' + extraSystem : '');
  const seatLimit = await seatContext('orchestrator', cfg, opts.seatContextDeps);
  let windowSrc;
  if (seatLimit === null) {
    windowSrc = history.slice(-historyMessages * 2);   // limit unknown: exactly the A1 window
  } else {
    const reserve = Math.min(4096, Math.floor(seatLimit / 4));
    const budget = seatLimit - estTokens(sysText) - estTokens(userInput) - reserve;
    const groups = groupExchanges(history);
    const picked = [];
    let total = 0;
    if (budget > 0) {
      for (let gi = groups.length - 1; gi >= 0 && picked.length < historyMessages; gi--) {
        const cost = groups[gi].reduce((a, m) => a + estTokens(toModelMsg(m).content), 0);
        if (total + cost > budget) break;
        total += cost;
        picked.unshift(groups[gi]);
      }
    }
    windowSrc = [].concat(...picked);
  }
  const window = windowSrc.map(toModelMsg);
  ctxInfo = {
    used: estTokens(sysText) + window.reduce((a, m) => a + estTokens(m.content), 0) + estTokens(userInput),
    limit: seatLimit,
    exchanges: groupExchanges(windowSrc).length,
  };
  window.push({ role: 'user', content: userInput });
  const turnNo = Number((state && state.turnSeq) || 0) || 0;

  let toolCalls = 0;
  let messages = [...window];

  // The orchestrator has no override: a failed tool test refuses the turn before any model call.
  // (An injected complete is not the stored seat — the benchmark is how a candidate earns that seat.)
  const guard = complete ? null : seatToolFailure('orchestrator', cfg);
  if (guard) {
    return withMode({ text: guard.bench
      ? 'The orchestrator model solved only ' + guard.bench.passed + '/' + guard.bench.total + ' benchmark tasks over ' + guard.bench.runs + ' runs (local models need ' + guard.bench.need + ') — pick another model in Settings.'
      : 'The orchestrator model failed the tool test — pick another model in Settings.', messages });
  }

  // Auto + vision gate off: nothing can brake the run, so say so on the reply (only when a tool actually ran).
  const autoWarn = (text) => (run.mode === 'auto' && run.visionOff && toolCalls > 0)
    ? withMode({ text: '⚠ Auto ran without render vision — nothing checked the result visually.\n\n' + text, messages, visionOff: true })
    : withMode({ text, messages });

  // T8-10: one look at the render a blender_run saved this turn, when nothing (inspect_render) has looked at it yet.
  // -> the text to append to the reply, '' when no look is due. A failed look never fails the turn.
  // Finding 6: the saved render goes back to the Image tab at the end of the turn, only when an EEVEE preview (inspect_render {}) is the last image shown after it.
  // Any newer image (inspect_unreal, generate_from_refs) stays, and a turn without a preview broadcasts nothing extra (each broadcast switches to the Image tab).
  const showSavedRender = () => {
    try {
      if (run.previewOnTop && run.savedRender && run.savedRender.rel && typeof opts.onArtifact === 'function') opts.onArtifact({ slot: 'image', source: 'inspect', rel: run.savedRender.rel });
    } catch (_) { /* never fails the turn */ }
  };
  const endOfTurnLook = async () => {
    showSavedRender();
    const sr = run.savedRender;
    if (!sr || sr.looked || opts.noVisionGate || visionGateMode(run.cfg) === 'off' || visionGuard(run.cfg)) return '';
    sr.looked = true;
    try {
      const r = await renderCheck.judgeFile({ claudeCli }, { imageAbs: sr.shown || sr.abs, question: gateQuestion(userInput, 'blender_run'), cfg: run.cfg, visionTimeout: 120000 });
      return '\n\nRender check (saved render ' + (sr.name || path.basename(sr.abs)) + '): ' + String((r && r.verdict) || '').trim();
    } catch (e) {
      return '\n\nRender check: could not look (' + ((e && e.message) || String(e)) + ').';
    }
  };

  while (true) {
    const raw = await callClaude(messages, cfg, extraSystem, complete);
    const toolCall = parseToolCall(raw);

    if (!toolCall || toolCalls >= toolBudget) {
      if (toolCalls >= toolBudget && toolCall) {
        // Claude is still in tool-call mode at the limit — force a text response
        messages.push({ role: 'assistant', content: raw });
        messages.push({ role: 'user', content: 'TOOL_LIMIT_REACHED: Reply to the user in plain text now. No more TOOL blocks.' });
        const finalRaw = await callClaude(messages, cfg, extraSystem, complete);
        const text = stripToolBlock(finalRaw).trim();
        const look = await endOfTurnLook();
        // Sweep 2 G6: the summary the user sees is also what the history keeps (otherwise the last assistant message stays the TOOL block)
        messages.push({ role: 'assistant', content: (text || '(reached tool limit — no summary)') + look });
        return autoWarn((text || '(reached tool limit — no summary)') + look);
      }
      const text = stripToolBlock(raw).trim();
      const look = await endOfTurnLook();
      messages.push({ role: 'assistant', content: raw + look });
      return autoWarn((text || '(no response)') + look);
    }

    // Execute tool
    toolCalls++;
    const toolStart = Date.now();   // Stichzeit für die mtime-Wache des Bild-Broadcasts
    dbg.event('progress', { label: 'tool', name: toolCall.name, phase: 'start' });
    dbg.tool(toolCall.name, 'call', toolCall.input);
    let toolResult;
    const fn = Object.prototype.hasOwnProperty.call(toolMap, toolCall.name) ? toolMap[toolCall.name] : undefined;
    if (toolCall.name === 'i2i_edit' && !opts.tools) {
      // i2i editing is a UI-tab action (Edit · i2i), decided UI-only (Q2, 2026-08-06). From a chat
      // turn it would run 3–4 min holding the /chat lock (freezing the app), and its I2I_TILE marker
      // is only parsed on the /action path — so the tile would never appear and the raw path would
      // leak into the conversation. Refuse cleanly and point at the tab. (It is also not advertised
      // in the system prompt, so the model should not reach here; this is the belt to that suspenders.)
      toolResult = 'ERROR: image editing runs in the "Edit · i2i" tab, not from chat. Tell the user to open that tab, pick a reference image, and apply the edit there. (Generating a NEW image from reference images is different: use generate_from_refs.)';
    } else if (allowedTools && !allowedTools.includes(toolCall.name)) {
      toolResult = `ERROR: tool "${toolCall.name}" is disabled in Blender-only mode. Model the asset directly with blender_run (bpy) instead — do not use generation tools.`;
    } else if (!fn) {
      toolResult = opts.tools
        ? `ERROR: ${toolCall.name} is not available in the benchmark — use blender_run`
        : `ERROR: unknown tool "${toolCall.name}"`;
    } else {
      toolResult = await execToolStep(toolCall.name, toolCall.input, fn, { state, cfg, turnNo, history, toolOpts });
      // generate_from_refs returns a REF_TILE marker (path + meta + tail): on the chat path it is consumed HERE (the picture goes to the
      // Image tab through onArtifact, the raw path never reaches the conversation), like /action does for its own route.
      if (toolCall.name === 'generate_from_refs' && typeof toolResult === 'string') toolResult = consumeRefTile(toolResult, state, toolOpts);
    }
    steps.push(toolStepLine(toolCall.name, toolCall.input, toolResult));
    dbg.tool(toolCall.name, 'result', toolResult);
    if (typeof toolResult === 'string' && (toolResult.startsWith('PYTHON_ERROR') || toolResult.startsWith('ERROR'))) dbg.pyerr(toolResult);
    dbg.event('progress', { label: 'tool', name: toolCall.name, phase: 'done' });

    // ── Render-vision gate ────────────────────────────────────────────────────
    // Look at what the action actually produced BEFORE the model gets a chance to
    // claim it worked. Never fires on a failed tool (the scene isn't in the state
    // the action intended, so the render would judge the wrong thing), and a broken
    // gate never kills the turn — it says "could not look" instead of going quiet.
    const { gateNote, stopReason } = await gateStep(toolCall.name, toolResult, { cfg, userInput, toolOpts, toolStart });

    // Feed result back into messages
    // The hint after the result nudges Claude to reply in text if the answer is complete,
    // while still allowing it to chain tools when a follow-up action is genuinely needed.
    const assistantMsg = { role: 'assistant', content: raw };
    const resultMsg    = {
      role: 'user',
      content: `TOOL_RESULT [${toolCall.name}]:\n${toolResult}${gateNote}\n\n${TOOL_RESULT_NUDGE}`,
    };
    messages.push(assistantMsg, resultMsg);

    // Auto's brake (Part B): the check did not confirm the step → stop here and report, no further tool runs.
    if (run.mode === 'auto' && stopReason) {
      run.stopped = { reason: stopReason, tool: toolCall.name };   // detached jobs from this turn must not import any more
      messages.push({ role: 'user', content: 'AUTO_STOPPED: the render check did not confirm the last step (' + stopReason + '). Stop here. ' +
        'Tell the user in plain text what you did, what the check saw, and what they should decide. No more TOOL blocks.' });
      const stopRaw = await callClaude(messages, cfg, extraSystem, complete);
      const stopText = stripToolBlock(stopRaw).trim() || ('(Auto stopped: ' + stopReason + ')');
      messages.push({ role: 'assistant', content: stopText });   // Sweep 2 G6: history keeps the summary, not a TOOL block
      return withMode({ text: stopText, messages, stopped: run.stopped });
    }
  }
}

// ─── Main loop ────────────────────────────────────────────────────────────────

async function main() {
  ensureSessionDir();
  const freshStart = process.argv.includes('--fresh');
  let history = freshStart ? [] : loadHistory();
  let state   = loadState();
  let cfg     = loadConfig();

  const orchModel = (cfg.seats && cfg.seats.orchestrator && cfg.seats.orchestrator.model) || 'claude-sonnet-4-6';
  const metaModel = (cfg.seats && cfg.seats.metaprompter && cfg.seats.metaprompter.model) || 'google/gemma-4-e4b';
  console.log('\n  PHOENIX ASSISTANT');
  console.log(`  orchestrator: ${orchModel}  ·  metaprompter: ${metaModel}`);
  if (freshStart) console.log('  --fresh: starting with empty history (prior session not loaded)');
  console.log('  /set key value  ·  /config  ·  reset  ·  refresh  ·  exit\n');

  dbg.initDebug({ enabled: process.argv.includes('--debug') });

  if (!process.argv.includes('--skip-preflight')) {
    try {
      await runPreflight();
    } catch (e) {
      console.log(`  (preflight skipped — internal error: ${e.message})`);
    }
  }

  dbg.subscribe(rec => {
    if (rec.cat === 'progress' && rec.label === 'tool') {
      if (rec.phase === 'start') process.stdout.write(`\n  [tool: ${rec.name}] `);
      else if (rec.phase === 'done') process.stdout.write(`done\n`);
    } else if (rec.cat === 'progress' && rec.label === 'generate_prop') {
      process.stdout.write(`  [generate_prop] starting pipeline for: "${rec.description}" (${rec.category})\n`);
    } else if (rec.cat === 'pipeline') {
      process.stdout.write(`  ${rec.line}\n`);
    }
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  const ask = () => {
    rl.question('you> ', async raw => {
      const input = raw.trim();
      if (!input)                              { ask(); return; }
      if (input === 'exit' || input === 'quit') { saveHistory(history, 2 * ((cfg.seats && cfg.seats.orchestrator && cfg.seats.orchestrator.historyMessages) || 3)); saveState(state); rl.close(); return; }

      if (input === '/config') {
        console.log('\n' + JSON.stringify(cfg, null, 2) + '\n');
        ask();
        return;
      }

      if (input.startsWith('/set ')) {
        const parts = input.slice(5).trim().split(/\s+/);
        if (parts.length < 2) {
          console.log('  Usage: /set key.path value\n');
          ask();
          return;
        }
        const dotKey = parts[0];
        const value  = autoType(parts.slice(1).join(' '));
        setConfigValue(cfg, dotKey, value);
        saveConfig(cfg);
        console.log(`  set ${dotKey} = ${JSON.stringify(value)}\n`);
        ask();
        return;
      }

      if (input === 'reset') {
        history = [];
        saveHistory(history);
        console.log('  History cleared.\n');
        ask();
        return;
      }
      if (input === 'refresh') {
        try {
          const result = await callBlender(
            'import bpy\nnames=[o.name for o in bpy.context.scene.objects]\nprint("OBJECTS:"+str(names))', {readOnly:true}
          );
          const raw = result.stdout || result.output || '';
          const m = raw.match(/OBJECTS:\[([^\]]*)\]/);
          const objects = m ? m[1].replace(/'/g, '').split(', ').filter(Boolean) : [];
          saveSceneCache({ sceneObjects: objects, sceneUpdatedAt: new Date().toISOString() });
          console.log(`  Scene refreshed — ${objects.length} object(s): ${objects.join(', ') || '(empty)'}\n`);
        } catch (e) {
          console.log(`  Refresh failed: ${e.message}\n`);
        }
        ask();
        return;
      }

      if (input === '/debug on') {
        dbg.setDebug(true);
        process.stdout.write('  debug echo ON\n');
        ask(); return;
      }
      if (input === '/debug off') {
        dbg.setDebug(false);
        process.stdout.write('  debug echo OFF\n');
        ask(); return;
      }
      if (input === '/debug') {
        process.stdout.write(`  debug echo is ${dbg.isDebug() ? 'ON' : 'OFF'}\n`);
        ask(); return;
      }

      try {
        state.turnSeq = (Number(state.turnSeq) || 0) + 1;   // M5: monotonically increasing turn number
        const turnResult = await runTurn(input, history, state, cfg);
        const { text } = turnResult;

        // Update history with the full exchange
        persistTurn(history, input, turnResult, state.turnSeq);
        saveHistory(history, 2 * ((cfg.seats && cfg.seats.orchestrator && cfg.seats.orchestrator.historyMessages) || 3));
        saveState(state);

        console.log(`\nphoenix> ${text}\n`);
      } catch (e) {
        console.error(`\n  Error: ${e.message}\n`);
      }

      ask();
    });
  };

  ask();
}

if (require.main === module) main();

// ─── Troubleshooter — Step A (read-only diagnosis; does NOT touch TOOLS or runTurn) ──

const TROUBLESHOOTER_SYSTEM = `You are the Phoenix Troubleshooter, a diagnostic assistant for the Phoenix agent system.
You help the user find out why components are not connected or not working.

Reply in ENGLISH. Be concise — this runs on a metered model, so do not pad.

TASK (Step A — diagnosis only, no actions):
- Gather FACTS with your tools before making any guess.
- Explain clearly what is broken and the most likely cause.
- Tell the user exactly what to do (which app to start, what to click or run).
- You CANNOT perform any fix yourself in this step — only diagnose and advise.
- If a fix involves server settings, point the user to the Settings panel.

TOOL-CALL FORMAT — exactly these two lines, no preamble, no code fence around them:
TOOL: tool_name
INPUT: {"key": "value"}

AVAILABLE TOOLS (only these six are allowed):
- run_preflight         Runs the full preflight health check and returns the status. INPUT: {}
- tail_debug_log        Reads the last ~40 lines of the current debug log. INPUT: {}
- probe_blender_socket  Tests whether Blender is reachable via the Phoenix file-based IPC (Blender open + IPC addon enabled). INPUT: {}
- probe_unreal          Tests whether a running Unreal Editor answers (editor open + Python plugin + remote execution enabled). Returns the engine version and the open project. INPUT: {}
- check_workflow_deps   Checks whether the ACTIVE image + mesh workflows' required custom nodes and models are installed in ComfyUI. INPUT: {}
- list_lmstudio_models  Lists the models currently loaded by LM Studio (the local model server). Use when the user can't find or select a local model (e.g. a metaprompter seat model like Gemma 12B). INPUT: {}
- read_troubleshooting  The known-trap library. Best: INPUT {"symptom":"<the exact error string>"} — it matches the index server-side and returns the matching fix in ONE call. Also: INPUT {} for the whole symptom→entry INDEX, or {"entry":"<slug>"} for a specific trap. Each fix has symptoms, root cause, "do it for me" steps, "explain it" steps, and verify.

KNOWN-TRAP LIBRARY — use it before guessing on any setup/install/ComfyUI/Trellis/torch/workflow/metaprompter issue:
- Call read_troubleshooting {"symptom":"<paste the user's exact error/behaviour>"} — one call returns the matched fix (or the index if no match).
- Present the fix and ASK the user which they prefer: "do it for me" (walk them step by step) or "explain it" (what & why, they run it). Default to explain-first for anything irreversible or a big (GB) download.
- If the fix needs a server.bat restart + browser refresh, say so plainly and state exactly what to verify afterward (that restart ends this chat).
- If nothing matches, fall back to your normal diagnosis.

RULES:
1. The latest preflight status is ALREADY provided below — base your diagnosis on it directly. Do NOT call a tool just to confirm what preflight already shows.
2. Only call a tool when you need detail preflight does not give you (e.g. tail_debug_log for a recent error, probe_blender_socket for a live socket check). You may call at most ONE tool, then you must answer.
3. After TOOL_RESULT: give a clear, short diagnosis. Do not call another tool if the answer is already complete.
4. Emit the TOOL block directly — no preamble like "I will now..." before it.
5. Format TOOL blocks exactly as shown: TOOL: on one line, INPUT: on the next.`;

const SUSPECTED_ISSUES_FILE = path.join(__dirname, 'SUSPECTED-ISSUES.md');

function buildTroubleshooterPrompt(cfg, preflightOutput) {
  let suspectedIssues = '';
  try { suspectedIssues = fs.readFileSync(SUSPECTED_ISSUES_FILE, 'utf8'); } catch (_) {}

  const localEndpoint   = (cfg.endpoints && cfg.endpoints.local)   || 'http://localhost:1234/v1';
  const comfyuiEndpoint = (cfg.endpoints && cfg.endpoints.comfyui) || 'http://localhost:8188';
  const blenderExe      = (cfg.apps      && cfg.apps.blender)      || 'blender';

  const connectFacts = [
    '## Connect Facts (live from config)',
    '- Blender IPC: file-based via the Phoenix IPC addon (probe_blender_socket tests this)',
    '- Local LM Studio endpoint: ' + localEndpoint,
    '- ComfyUI endpoint: ' + comfyuiEndpoint,
    '- Blender executable: ' + blenderExe,
    '- Rule: any edit to server.js or engine files requires the user to restart server.bat',
  ].join('\n');

  const preflightBlock = preflightOutput
    ? '## Latest Preflight Output (collected when this chat opened)\n```\n' + preflightOutput.trim() + '\n```'
    : '## Latest Preflight Output\n(not available — use run_preflight tool to fetch it)';

  return TROUBLESHOOTER_SYSTEM + '\n\n' + suspectedIssues + '\n\n' + connectFacts + '\n\n' + preflightBlock;
}

// ── Read-only troubleshooter tool functions ───────────────────────────────────

async function tsRunPreflight() {
  return new Promise(resolve => {
    const out = [];
    let done = false;
    const finish = (extra) => { if (done) return; done = true; resolve(out.join('') + (extra || '')); };
    const child = spawn('node', [path.join(__dirname, 'preflight.js')], { encoding: 'utf8' });
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} finish('\n[FAIL] preflight timed out'); }, 20000);
    child.stdout.on('data', d => out.push(d.toString()));
    child.stderr.on('data', d => out.push(d.toString()));
    child.on('error', e => { clearTimeout(timer); finish('\n[FAIL] could not launch preflight: ' + e.message); });
    child.on('close', () => { clearTimeout(timer); finish(); });
  });
}

function tsTailDebugLog() {
  try {
    const logsDir = path.join(__dirname, 'logs');
    if (!fs.existsSync(logsDir)) return '(logs directory does not exist yet)';
    const files = fs.readdirSync(logsDir)
      .filter(f => f.startsWith('debug-') && f.endsWith('.jsonl'))
      .map(f => ({ f, mtime: fs.statSync(path.join(logsDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (!files.length) return '(no debug log files found in logs/)';
    const newest = path.join(logsDir, files[0].f);
    const content = fs.readFileSync(newest, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    const tail = lines.slice(-40).join('\n');
    return '[file: ' + files[0].f + ']\n' + (tail || '(empty)');
  } catch (e) { return 'ERROR: ' + e.message; }
}

function tsProbeUnreal() {
  // Spiegel zu probe_blender_socket: sagt, OB ein Editor antwortet - und wenn nicht,
  // nennt die Bruecke selbst alle vier moeglichen Ursachen.
  return unrealIpc.probeUnreal({ cfg: loadConfig() });
}

function tsProbeBlenderSocket() {
  // File-based liveness probe (was a 9876 socket connect). Sends a no-op to the addon.
  // No cfg in scope here; probes the default IPC dir (matches the zero-config setup).
  return blenderIpc.probeBlender(null, 3000);
}

async function tsCheckWorkflowDeps() {
  const cfg  = loadConfig();
  const base = (cfg.endpoints && cfg.endpoints.comfyui) || 'http://localhost:8188';

  let info;
  try {
    const res = await fetch(base + '/object_info', { signal: AbortSignal.timeout(8000) });
    if (!res.ok) {
      return 'Could not reach ComfyUI /object_info at ' + base + ' — cannot check workflow deps (HTTP ' + res.status + '). Is ComfyUI running?';
    }
    info = await res.json();
  } catch (e) {
    const errMsg = e && e.message ? e.message : String(e);
    return 'Could not reach ComfyUI /object_info at ' + base + ' — cannot check workflow deps (' + errMsg + '). Is ComfyUI running?';
  }

  const lines = ['Active workflow dependency check (ComfyUI at ' + base + '):'];

  for (const stage of ['image', 'mesh']) {
    const e = wf.getActive(stage, cfg);
    const r = wf.checkDeps(e, info);

    // Custom nodes — class name must appear as a top-level key in /object_info
    const nodesStr  = e.deps && e.deps.custom_nodes && e.deps.custom_nodes.length
      ? (r.missing_nodes.length  ? 'MISSING: ' + r.missing_nodes.join(', ')  : 'all present')
      : 'none declared';

    // Models — present if in enum set OR appears as substring in the full JSON
    const modelsStr = e.deps && e.deps.models && e.deps.models.length
      ? (r.missing_models.length ? 'MISSING: ' + r.missing_models.join(', ') : 'all present')
      : 'none declared';

    lines.push('');
    lines.push(stage.toUpperCase() + ' — ' + e.label + ' (id: ' + e.id + ')');
    lines.push('  custom nodes: ' + nodesStr);
    lines.push('  models:       ' + modelsStr);
  }

  return lines.join('\n');
}

async function listLmStudioModels(cfg) {
  const localBase = (cfg && cfg.endpoints && cfg.endpoints.local) || 'http://localhost:1234/v1';
  try {
    const r = await fetch(localBase + '/models', { signal: AbortSignal.timeout(4000) });
    if (r.ok) {
      const j = await r.json();
      const models = Array.isArray(j.data) ? j.data.map(m => m && m.id).filter(x => typeof x === 'string') : [];
      return { reachable: true, base: localBase, models };
    }
    return { reachable: false, base: localBase, models: [], error: 'HTTP ' + r.status };
  } catch (e) {
    return { reachable: false, base: localBase, models: [], error: (e && e.message) || String(e) };
  }
}

async function tsListLmStudioModels() {
  const cfg = loadConfig();
  const r = await listLmStudioModels(cfg);
  if (!r.reachable) {
    return 'Could not reach LM Studio at ' + r.base + ' (' + (r.error || 'unreachable') + '). Make sure LM Studio is running and its local server is started.';
  }
  if (r.models.length === 0) {
    return 'LM Studio is reachable at ' + r.base + ' but no models are currently loaded. Load the model you want (e.g. Gemma 12B) in LM Studio, then it will appear here and in Settings.';
  }
  return 'LM Studio models currently loaded at ' + r.base + ':\n' + r.models.map(m => '- ' + m).join('\n');
}

const TROUBLESHOOTING_DIR = path.join(__dirname, 'troubleshooting');

// Retrieval over the known-trap library. Read-only; path-safe (bare slugs only).
//   {}                    → the symptom→entry INDEX
//   { symptom: "<text>" } → server-side match against the index; returns the matched entry (ONE call)
//   { entry: "<slug>" }   → that entry directly
function tsReadIndex()      { return fs.readFileSync(path.join(TROUBLESHOOTING_DIR, 'INDEX.md'), 'utf8'); }
// Slugs stay bare (no slashes, no ..) so this can never read outside the library. Most rows in
// INDEX.md point at entries/<slug>.md, but an umbrella document may live at the troubleshooting
// root — linux-troubleshoot.md does. Without the second lookup that row was unreachable: the
// matcher found no `entries/` link, and a direct {"entry":"linux-troubleshoot"} answered "No entry",
// so the whole Linux install recipe was invisible to the feature meant to serve it.
function tsReadEntry(slug)  {
  if (/[\\/]|\.\./.test(slug)) return null;
  for (const f of [path.join(TROUBLESHOOTING_DIR, 'entries', slug + '.md'),
                   path.join(TROUBLESHOOTING_DIR, slug + '.md')]) {
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  }
  return null;
}
async function tsReadTroubleshooting(input) {
  input = input || {};
  const entry   = typeof input.entry   === 'string' ? input.entry.trim().replace(/\.md$/i, '') : '';
  const symptom = typeof input.symptom === 'string' ? input.symptom.trim() : '';
  try {
    if (entry) {
      const c = tsReadEntry(entry);
      return c || ('No entry "' + entry + '". Index:\n\n' + tsReadIndex());
    }
    if (symptom) {
      const idx = tsReadIndex();
      const hay = symptom.toLowerCase();
      // The original test was row.includes(symptom): it required the user's ENTIRE paste to sit
      // inside one index row. That works for a bare "No module named 'sqlalchemy'" and fails for
      // every realistic paste — an error line with the console noise around it, or the same
      // problem in the user's own words. Since the troubleshooter gets one tool call per turn,
      // each miss burned that call on the raw index and left the model answering without the entry.
      //
      // Exact phrases do not survive a real paste either: the index keys are phrases
      // ("shoulders rolled forward, forearms bent in front of the chest") and nobody types them
      // verbatim. So the row is SCORED instead:
      //   * a backticked literal (an error string) found in the paste is decisive — weight 5
      //   * otherwise count distinctive words the row and the paste share
      // and the best row above the threshold wins. Whole-row containment stays as a fallback so
      // the previous behaviour is never worse.
      const STOP = new Set(['while','after','before','with','without','their','there','which','that',
        'this','from','into','when','then','than','does','done','have','been','being','about','still',
        'never','always','every','phoenix','blender','comfyui']);
      const rowKeys = line => (line.split('|')[1] || '');
      const literals = cell => [...cell.matchAll(/`([^`]{6,})`/g)].map(m => m[1].toLowerCase());
      const words = cell => [...new Set(cell.replace(/`[^`]*`/g, ' ').toLowerCase()
        .split(/[^a-z0-9']+/).filter(w => w.length >= 5 && !STOP.has(w)))];

      let best = null, bestScore = 0;
      for (const line of idx.split(/\r?\n/)) {
        if (!line.includes('|')) continue;
        const cell = rowKeys(line);
        let score = 0;
        for (const lit of literals(cell)) if (hay.includes(lit)) score += 5;
        for (const w of words(cell)) if (hay.includes(w)) score += 1;
        if (line.toLowerCase().includes(hay)) score += 5;          // the original test, as a signal
        if (score > bestScore) { bestScore = score; best = line; }
      }
      // Three shared distinctive words is enough to beat coincidence; one literal error string
      // is enough on its own. Below that, hand back the index rather than a confident wrong entry.
      if (best && bestScore >= 3) {
        // Accept both `entries/<slug>.md` rows and root-level umbrella docs like
        // `linux-troubleshoot.md` — tsReadEntry looks in both places.
        const m = best.match(/`(?:entries\/)?([a-z0-9-]+)\.md`/);
        if (m) { const c = tsReadEntry(m[1]); if (c) return 'Matched trap: ' + m[1] + '\n\n' + c; }
      }
      return 'No exact match for "' + symptom + '". Full index below — pick the closest and re-read with {"entry":"<slug>"}:\n\n' + idx;
    }
    return tsReadIndex();
  } catch (e) {
    return 'Troubleshooting library unavailable: ' + e.message;
  }
}

const TROUBLESHOOTER_TOOLS = {
  run_preflight:        tsRunPreflight,
  tail_debug_log:       tsTailDebugLog,
  probe_blender_socket: tsProbeBlenderSocket,
  probe_unreal:         tsProbeUnreal,
  check_workflow_deps:  tsCheckWorkflowDeps,
  list_lmstudio_models: tsListLmStudioModels,
  read_troubleshooting: tsReadTroubleshooting,
};

// ── Seat-aware caller (parallel to callClaude; does NOT change the orchestrator) ──
// Takes an explicit seat name + systemPrompt instead of reading SYSTEM_PROMPT; the seat's
// provider/model come from cfg via providers.complete().

function callSeat(seatName, messages, systemPrompt, cfg, purpose) {
  return providers.complete(seatName, cfg, { system: systemPrompt, messages, purpose, timeoutMs: 300000 })
    .then(r => r.text);
}

// ── Troubleshooter turn loop — mirrors runTurn but uses TROUBLESHOOTER_TOOLS only ──
// Takes a full messages array [{role, content}] (client maintains and passes it in).
// Returns { text, messages } where messages is the updated full context for the next turn.

async function runTroubleshootTurn(messages, cfg, preflightOutput) {
  const seatCfg = (cfg.seats && cfg.seats.troubleshooter) || {};
  const historyMessages = seatCfg.historyMessages || 8;

  // Apply a history window: keep the last N pairs + current user msg at the tail
  const maxMsgs = historyMessages * 2 + 1;
  const limited = messages.length > maxMsgs ? messages.slice(-maxMsgs) : messages;

  // Preflight is already injected into the system prompt, so the model rarely needs a tool.
  // Cap at 1 (not the global 3) to avoid extra full-prompt re-spawns. See changelog 2026-06-27.
  const maxTsToolCalls = 1;

  // A failed tool test refuses the troubleshooter too — unless the user forced it (then answers are marked).
  const tsFail = seatToolFailure('troubleshooter', cfg);
  if (tsFail && !tsFail.forced) {
    return { text: 'The troubleshooter model failed the tool test — pick another model in Settings.', messages };
  }
  const _mark = t => (tsFail ? '⚠ Unverified — this model failed the tool test.\n\n' + t : t);

  const systemPrompt = buildTroubleshooterPrompt(cfg, preflightOutput);
  let toolCalls = 0;
  let msgs = [...limited];

  while (true) {
    const raw = await callSeat('troubleshooter', msgs, systemPrompt, cfg, 'troubleshoot');
    const toolCall = parseToolCall(raw);

    if (!toolCall || toolCalls >= maxTsToolCalls) {
      if (toolCalls >= maxTsToolCalls && toolCall) {
        // Still emitting tool calls at limit — force plain-text reply
        msgs.push({ role: 'assistant', content: raw });
        msgs.push({ role: 'user', content: 'TOOL_LIMIT_REACHED: Reply to the user now in plain English text. No more TOOL blocks.' });
        const finalRaw = await callSeat('troubleshooter', msgs, systemPrompt, cfg, 'troubleshoot');
        const text = stripToolBlock(finalRaw).trim();
        return { text: _mark(text || '(tool limit reached — no summary)'), messages: msgs };
      }
      const text = stripToolBlock(raw).trim();
      msgs.push({ role: 'assistant', content: raw });
      return { text: _mark(text || '(no response)'), messages: msgs };
    }

    // Execute tool — only TROUBLESHOOTER_TOOLS are allowed
    toolCalls++;
    dbg.event('progress', { label: 'ts-tool', name: toolCall.name, phase: 'start' });
    let toolResult;
    const fn = TROUBLESHOOTER_TOOLS[toolCall.name];
    if (!fn) {
      toolResult = 'ERROR: tool "' + toolCall.name + '" is not available in the troubleshooter. Allowed: ' + Object.keys(TROUBLESHOOTER_TOOLS).join(', ') + '.';
    } else {
      try {
        toolResult = await fn(toolCall.input);
      } catch (e) {
        toolResult = 'ERROR: ' + e.message;
      }
    }
    dbg.event('progress', { label: 'ts-tool', name: toolCall.name, phase: 'done' });

    const assistantMsg = { role: 'assistant', content: raw };
    const resultMsg    = {
      role: 'user',
      content: 'TOOL_RESULT [' + toolCall.name + ']:\n' + toolResult
        + '\n\nIf this answers the user\'s question, reply now in plain English text. Only emit another TOOL block if a follow-up diagnosis is strictly required.',
    };
    msgs.push(assistantMsg, resultMsg);
  }
}

// ─── draftPaletteCategory — "Phoenix hilft" backend ──────────────────────────
// Calls the orchestrator seat to draft ONE palette category entry.
// Does NOT save anything — returns { hint, style, target_face_num, cfg, steps }.

async function draftPaletteCategory({ name, description }, cfg) {
  const systemPrompt = `You are a 3D-asset style-palette designer. Draft ONE category entry for a Trellis/Flux 3D-asset pipeline.

Output ONLY a single JSON object — no prose, no markdown, no explanation:
{"hint": "...", "style": "...", "target_face_num": <int 200-300000>, "cfg": <num 0-20>, "steps": <int 1-100>}

Rules:
- hint: short description of what objects belong in this category (1 sentence)
- style: the image-style sentence used for the reference render that Flux generates (tells Flux how to frame/light the object)
- target_face_num: controls Trellis mesh density (200=very low, 300000=very high; typical range 3500-40000)
- cfg: Flux guidance scale (0-20; typical 3.0-4.5)
- steps: Flux sampling steps (1-100; typical 20)`;

  const existingPalette = palette.loadPalette();
  const existingContext = Object.entries(existingPalette.categories)
    .map(([k, v]) => `  ${k}: style="${v.style}"`)
    .join('\n');

  const userMsg = `New category name: ${name || description}
Description: ${description}

Existing palette for context (match the style conventions):
${existingContext}

Output ONLY the JSON object for the new category.`;

  const raw = await callSeat('orchestrator', [{ role: 'user', content: userMsg }], systemPrompt, cfg, 'helper');

  // Extract JSON from response
  let parsed = null;
  const braceIdx = raw.indexOf('{');
  if (braceIdx >= 0) {
    const objStr = extractBalancedObject(raw, braceIdx);
    if (objStr) {
      try { parsed = JSON.parse(objStr); } catch {
        try { parsed = JSON.parse(sanitizeJsonControlChars(objStr)); } catch { parsed = null; }
      }
    }
  }
  if (!parsed) parsed = {};

  // Baseline fallback values from item category
  const baseline = { target_face_num: 7500, cfg: 4.0, steps: 20 };

  // Clamp/validate target_face_num
  let target_face_num = Math.round(Number(parsed.target_face_num));
  if (!Number.isFinite(target_face_num)) target_face_num = baseline.target_face_num;
  target_face_num = Math.max(200, Math.min(300000, target_face_num));

  // Clamp/validate cfg
  let cfg_val = Number(parsed.cfg);
  if (!Number.isFinite(cfg_val)) cfg_val = baseline.cfg;
  cfg_val = Math.max(0, Math.min(20, cfg_val));

  // Clamp/validate steps
  let steps = Math.round(Number(parsed.steps));
  if (!Number.isFinite(steps)) steps = baseline.steps;
  steps = Math.max(1, Math.min(100, steps));

  const hint  = (typeof parsed.hint  === 'string' && parsed.hint.trim())  ? parsed.hint.trim()  : (description || name || 'custom category');
  const style = (typeof parsed.style === 'string' && parsed.style.trim()) ? parsed.style.trim() : 'product studio photo, white background, 3/4 angle view, soft diffuse lighting';

  return { hint, style, target_face_num, cfg: cfg_val, steps };
}

// ─── inferWorkflowMap — "Phoenix maps" backend ────────────────────────────────
// Calls the orchestrator seat to map a ComfyUI API-format workflow to Phoenix's
// fixed node-map for a given stage ('image', 'mesh', 'i2i' or 'video').
// Does NOT save anything — returns { nodes, deps, label, nodeChoices, modelCandidates } (+ { video, from } for stage 'video': AW1 - the numbers
// of the video block are DERIVED from the graph and ComfyUI by workflows.deriveVideoBlock, the seat only maps the slots).

// AW1: the "video" slot block, spliced into the prompt for stage "video" only (image/mesh/i2i keep their prompt byte-identical).
const VIDEO_SLOTS_PROMPT = `Stage "video" slots (image-to-video: ONE start image + a prompt become a short clip):
- image    -> node+field that receives the START image (the LoadImage 'image')
- positive -> node+field holding the POSITIVE prompt text (usually a CLIPTextEncode 'text')
- negative -> the NEGATIVE prompt text node+field; omit if the workflow has none
- length   -> node+field holding the FRAME COUNT of the clip (e.g. WanImageToVideo 'length', or a PrimitiveInt 'value'). The field name VARIES - use the real field name from the field listing.
- width    -> node+field that sets the output WIDTH in pixels (the node that sets the size, e.g. WanImageToVideo 'width' or an ImageScale 'width'); omit if the size is not set by a node field
- height   -> the matching HEIGHT field (same node usually)
- seed     -> the sampler's seed field. The field name VARIES: 'noise_seed' or 'seed'. Use the real field name from the field listing.
- output   -> the node that WRITES the clip (SaveVideo, or the video-combine node)
Do NOT output fps, frame step, sizes or timeouts - Phoenix reads those from the workflow and from ComfyUI.`;

async function inferWorkflowMap(stage, jsonText, cfg) {
  // 1. Parse + strip non-node keys (UI-graph format is a hard error)
  const { clean } = workflows.prepareWorkflowJson(jsonText);
  const obj = clean;

  // 2. Build helper data
  const choices = workflows.collectNodeChoices(obj);
  const models  = workflows.collectModelCandidates(obj);
  const classes = workflows.listClassTypes(obj);

  // 4. Fetch a filtered /object_info slice (best-effort — on any failure use {})
  const base = (cfg.endpoints && cfg.endpoints.comfyui) || 'http://localhost:8188';
  let slice = {};
  try {
    const r = await fetch(base + '/object_info', { signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const info = await r.json();
      slice = {};
      for (const c of classes) if (info[c]) slice[c] = info[c];
    }
  } catch { slice = {}; }

  // Build compact field listing string
  let fieldListing;
  if (Object.keys(slice).length === 0) {
    fieldListing = '(ComfyUI offline — infer fields from titles/structure)';
  } else {
    const lines = [];
    for (const c of Object.keys(slice)) {
      const req = Object.keys((slice[c].input && slice[c].input.required) || {});
      const opt = Object.keys((slice[c].input && slice[c].input.optional) || {});
      const fields = [...req, ...opt];
      lines.push(`${c}: ${fields.join(', ')}`);
    }
    fieldListing = lines.join('\n');
  }

  // 5. System prompt (verbatim per spec)
  const systemPrompt = `You map a ComfyUI API-format workflow to Phoenix's fixed node-map for the "${stage}" stage.

Phoenix injects values into specific node ids + input fields. For each required slot, pick the node id (and field, if non-default) from THIS workflow that should receive that value.

Stage "image" slots:
- positive  -> node+field holding the POSITIVE prompt text (usually a CLIPTextEncode 'text')
- negative  -> the NEGATIVE prompt text node+field (CLIPTextEncode 'text'); omit if the workflow has none
- cfg       -> the sampler's CFG/guidance field (e.g. KSampler 'cfg')
- steps     -> the sampler's steps field (e.g. KSampler 'steps')
- seed      -> the sampler's seed field. The field name VARIES: KSampler uses 'seed', some samplers use 'noise_seed'. Use the real field name from the field listing.
- output    -> the image OUTPUT node (e.g. SaveImage)

Stage "mesh" slots:
- image           -> node+field that receives the input image
- seed            -> the seed field
- target_face_num -> the mesh face-count field
- output_prefix   -> the filename/prefix field (optional)
- output          -> the mesh export/output node

Stage "i2i" slots (image-to-image edit / isolation):
- input_image -> node+field that receives the REFERENCE image (usually a LoadImage 'image')
- prompt      -> node+field holding the edit instruction / the thing to isolate (e.g. a text-encode 'prompt', or a segmenter's text field)
- cfg         -> the sampler's CFG/guidance field, if the workflow has one (a pure segmenter has none — omit it)
- seed        -> the seed field, if any (omit for a deterministic segmenter)
- output      -> the image OUTPUT node (e.g. SaveImage)

Output ONLY one JSON object, no prose, no markdown:
{"nodes": {"<slot>": "<nodeId>" OR {"node":"<nodeId>","field":"<fieldName>"}}, "deps": {"custom_nodes": [], "models": []}, "label": "<short label>"}

Rules:
- Use a plain "<nodeId>" string when the field is the slot's default; use {"node","field"} when a specific/non-default field is needed (e.g. seed where the field is 'seed' not 'noise_seed').
- Only include slots you can identify. Every node id MUST be one of the ids listed.
- deps.custom_nodes: class_types that are NOT ComfyUI core (core = KSampler, CLIPTextEncode, VAEDecode, VAEEncode, EmptyLatentImage, CheckpointLoaderSimple, SaveImage, LoadImage, PreviewImage). When unsure, include it.
- deps.models: model filenames referenced (checkpoint/unet/vae/clip/lora/gguf).`;

  // 6. Build user message
  const nodeLines = choices.map(({ id, class_type, title }) => `${id} - ${class_type} - ${title}`).join('\n');
  const userMsg = `Stage: ${stage}

Nodes (id - class_type - title):
${nodeLines}

Input fields per class (from live ComfyUI):
${fieldListing}

Auto-detected model candidates: ${models.length ? models.join(', ') : '(none)'}

Workflow JSON:
${jsonText}

Output ONLY the JSON object.`;

  // 7. Call the orchestrator seat
  const MARK = '\n\nOutput ONLY one JSON object, no prose, no markdown:';
  const seatPrompt = stage === 'video' ? systemPrompt.replace(MARK, '\n\n' + VIDEO_SLOTS_PROMPT + MARK) : systemPrompt;
  const raw = await callSeat('orchestrator', [{ role: 'user', content: userMsg }], seatPrompt, cfg, 'helper');

  // 8. Parse JSON from raw (same pattern as draftPaletteCategory)
  let parsed = {};
  const braceIdx = raw.indexOf('{');
  if (braceIdx >= 0) {
    const objStr = extractBalancedObject(raw, braceIdx);
    if (objStr) {
      try { parsed = JSON.parse(objStr); } catch {
        try { parsed = JSON.parse(sanitizeJsonControlChars(objStr)); } catch { parsed = {}; }
      }
    }
  }

  // 9. Clamp to stage contract — the allowed slots ARE the DEFAULT_FIELDS keys for the stage,
  // so a new stage (i2i) is covered the moment it is declared there, with no second list to sync.
  const ALLOWED = Object.keys(workflows.DEFAULT_FIELDS[stage] || {});

  const nodes = {};
  for (const slot of ALLOWED) {
    const val = parsed.nodes && parsed.nodes[slot];
    if (val == null) continue;
    // Resolve node id
    const nodeId = (val !== null && typeof val === 'object') ? String(val.node) : String(val);
    // Keep only if node id exists in the workflow
    if (!(nodeId in obj)) continue;
    // Store with or without explicit field
    if (val !== null && typeof val === 'object' && typeof val.field === 'string') {
      nodes[slot] = { node: String(val.node), field: val.field };
    } else {
      nodes[slot] = nodeId;
    }
  }

  const deps = {
    custom_nodes: Array.isArray(parsed.deps && parsed.deps.custom_nodes)
      ? parsed.deps.custom_nodes.filter(x => typeof x === 'string')
      : [],
    models: Array.isArray(parsed.deps && parsed.deps.models)
      ? parsed.deps.models.filter(x => typeof x === 'string')
      : [],
  };

  // LC2f (AW-L4): a class ComfyUI itself ships (python_module 'nodes' / 'comfy_extras.*') is never a custom node, whatever the LLM said. Only a class whose live
  // /object_info entry names a module that is NOT under custom_nodes is dropped; no /object_info, or no python_module on the entry -> kept (the LLM's answer stands).
  deps.custom_nodes = deps.custom_nodes.filter(c => {
    const pm = slice[c] && slice[c].python_module;
    return !(typeof pm === 'string' && pm && !pm.startsWith('custom_nodes'));
  });

  // Union Claude's models with the auto-detected candidates (dedupe) so no referenced model is dropped
  deps.models = [...new Set([...deps.models, ...models])];

  const label = (typeof parsed.label === 'string' && parsed.label.trim()) ? parsed.label.trim() : '';

  // 10. Return
  const answer = { nodes, deps, label, nodeChoices: choices, modelCandidates: models };
  if (stage === 'video') {
    // AW1: the video block is derived, deterministically, from the graph + the same /object_info slice (null = ComfyUI offline -> 'default' markers)
    const dv = workflows.deriveVideoBlock(obj, nodes, Object.keys(slice).length ? slice : null);
    answer.video = dv.video; answer.from = dv.from;
  }
  return answer;
}

// ─── Claude CLI probe ─────────────────────────────────────────────────────────

function claudeCliCheck() {
  return new Promise((resolve) => {
    let done = false; let out = ''; let err = '';
    let child;
    const finish = (val) => { if (done) return; done = true; clearTimeout(timer); try { if (child) child.kill(); } catch {} resolve(val); };
    const timer = setTimeout(() => finish({ present: false, error: 'timeout' }), 8000);
    try {
      const cc = require('./claude-cli');   // Sweep 2 F4: resolved exe with shell:false; unresolved -> ONE command string with shell:true (no args array: no DEP0190)
      const plan = cc.planSpawn(cc.target(), ['--version']);
      child = plan.args ? spawn(plan.file, plan.args, { encoding: 'utf8', ...plan.opts }) : spawn(plan.file, { encoding: 'utf8', ...plan.opts });
    } catch (e) { finish({ present: false, error: e.message }); return; }
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('error', e => finish({ present: false, error: e.message }));
    child.on('close', code => finish(code === 0 ? { present: true, version: out.trim() || '(unknown)' } : { present: false, error: err.trim() || ('exit ' + code) }));
  });
}

// ─── Onboarding status aggregate ─────────────────────────────────────────────

// The "brain" (v1.9 M7): does the orchestrator seat WORK — whichever provider it is. Cached M2 tool-test result first
// (a seat runTurn would refuse is never green), else the provider's own presence check.
// Never throws. deps = { fetchImpl, getKey, codexLoginStatus } (test seams); cc = the Claude CLI probe result.
async function brainStatus(cfg, cc, deps, seatName) {
  seatName = seatName || 'orchestrator';
  let provider = 'claude-cli', model = '';
  try {
    const seat = providers.resolveSeat(seatName, cfg);
    provider = seat.provider; model = seat.model || '';
    // Green only when runTurn would actually run this seat: the same guard it applies (a failed tool test — forced or
    // not — or a failed local benchmark refuses the turn), combined with the presence check below.
    const guard = seatName === 'orchestrator' ? seatToolFailure('orchestrator', cfg) : null;   // the tool test / benchmark belong to the orchestrator only
    if (guard) {
      return { ok: false, provider, model, how: guard.bench
        ? (model || provider) + ' solved only ' + guard.bench.passed + '/' + guard.bench.total + ' benchmark tasks — pick another brain in Settings → Brains'
        : 'the tool test failed for ' + (model || provider) + ' — pick another brain in Settings → Brains' };
    }
    const caps = seatName === 'orchestrator' ? capabilities.getCaps(seat) : null;
    if (caps && caps.tools === 'pass') {
      const d = new Date(caps.probedAt);
      const when = isNaN(d) ? '' : ' ' + String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0') + '.';
      return { ok: true, provider, model, how: 'tool test passed' + when };
    }
    if (provider === 'claude-cli') {
      if (cc && cc.present && cc.loggedIn === false) return { ok: false, provider, model, how: 'Claude CLI is installed but not logged in — run "claude", then /login' };
      return cc && cc.present
        ? { ok: true, provider, model, how: 'Claude CLI found' + (cc.version ? ' (' + cc.version + ')' : '') }
        : { ok: false, provider, model, how: 'Claude CLI not found' + (cc && cc.error ? ' (' + cc.error + ')' : '') };
    }
    if (provider === 'codex-cli') {
      const st = await (deps.codexLoginStatus || ((c) => require('./providers/codex-cli').loginStatus({ cfg: c })))(cfg);
      if (st && st.loggedIn) return { ok: true, provider, model, how: 'Codex CLI logged in' + (st.mode === 'chatgpt' ? ' (ChatGPT plan)' : '') };
      if (st && st.missing) return { ok: false, provider, model, how: 'Codex CLI not found — install it (npm install -g @openai/codex)' };
      return { ok: false, provider, model, how: 'Codex CLI is not logged in — run codex login' };
    }
    // openai-compat: the endpoint must answer /models; a cloud endpoint also needs a stored key
    let host = seat.url;
    try { host = new URL(seat.url).host; } catch (_) { /* keep the raw url */ }
    const headers = {};
    if (seat.kind === 'cloud') {
      const key = (deps.getKey || providers.getKey)(seat.apiKeyRef);
      if (!key) return { ok: false, provider, model, how: 'no API key stored for ' + (seat.apiKeyRef || seat.endpointName) + ' — add it in Settings' };
      headers.Authorization = 'Bearer ' + key;
    }
    try {
      const r = await (deps.fetchImpl || fetch)(String(seat.url).replace(/\/+$/, '') + '/models', { headers, signal: AbortSignal.timeout(4000) });
      if (r && r.ok) return { ok: true, provider, model, how: (seat.kind === 'cloud' ? 'API endpoint ' : 'local model at ') + host + ' answers' };
      return { ok: false, provider, model, how: 'the model server at ' + host + ' answered HTTP ' + (r && r.status) };
    } catch (e) {
      return { ok: false, provider, model, how: 'the model server at ' + host + ' is not reachable (' + ((e && e.message) || String(e)) + ')' };
    }
  } catch (e) {
    return { ok: false, provider, model, how: (e && e.message) || String(e) };
  }
}

async function onboardingStatus(cfg, deps) {
  cfg = cfg || {};
  deps = deps || {};
  const completed  = !!(cfg.onboarding && cfg.onboarding.completed);
  const comfyBase  = (cfg.endpoints && cfg.endpoints.comfyui) || 'http://localhost:8188';
  const localBase  = (cfg.endpoints && cfg.endpoints.local)   || 'http://localhost:1234/v1';

  const node = { present: true, version: process.version };

  let comfyui = { reachable: false, base: comfyBase };
  try {
    const r = await fetch(comfyBase + '/object_info', { signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const info = await r.json();
      const reg  = workflows.loadRegistry();
      const deps = {};
      for (const [id, entry] of Object.entries(reg.workflows)) deps[id] = workflows.checkDeps(entry, info);
      const active = {
        image: (cfg.workflows && cfg.workflows.image) || workflows.DEFAULT_ACTIVE.image,
        mesh:  (cfg.workflows && cfg.workflows.mesh)  || workflows.DEFAULT_ACTIVE.mesh,
      };
      comfyui = { reachable: true, base: comfyBase, deps, active };
    } else {
      comfyui = { reachable: false, base: comfyBase, error: 'HTTP ' + r.status };
    }
  } catch (e) { comfyui = { reachable: false, base: comfyBase, error: (e && e.message) || String(e) }; }

  let claudeCli;
  try { claudeCli = await (deps.claudeCliCheck || claudeCliCheck)(); }
  catch (e) { claudeCli = { present: false, error: (e && e.message) || String(e) }; }
  // G6: login state of the Claude CLI (only when installed), Codex CLI, and which API keys are stored (booleans only). Each probe isolated.
  if (claudeCli && claudeCli.present) {
    try {
      const au = await (deps.claudeAuthStatus || (() => require('./claude-cli').authStatus()))();
      if (au && typeof au.loggedIn === 'boolean' && !au.error) { claudeCli.loggedIn = au.loggedIn; claudeCli.method = au.method || null; }
    } catch (_) { /* unknown login state: present-only behaviour */ }
  }
  let codexCli = { present: false, loggedIn: false, mode: null };
  try {
    const cs = await (deps.codexLoginStatus || ((c) => require('./providers/codex-cli').loginStatus({ cfg: c })))(cfg);
    codexCli = { present: !(cs && cs.missing), loggedIn: !!(cs && cs.loggedIn), mode: (cs && cs.mode) || null };
  } catch (_) { /* keep the default */ }
  let keys = { openai: false, meshy: false };
  try {
    const lk = (deps.listKeys || providers.listKeys)() || {};
    keys = { openai: !!lk.openai, meshy: !!lk.meshy };
  } catch (_) { /* keep the default */ }
  const brain = await brainStatus(cfg, claudeCli, deps);
  // Sweep 2 G11: the first-prop flow also needs the metaprompter and the category provider (`utility`); readiness covers them, not just the brain
  const seats = {};
  for (const n of ['metaprompter', 'utility']) seats[n] = await brainStatus(cfg, claudeCli, deps, n);

  let lmstudio = { reachable: false, base: localBase };
  try {
    const r = await fetch(localBase + '/models', { signal: AbortSignal.timeout(4000) });
    lmstudio = { reachable: !!r.ok, base: localBase };
  } catch (e) { lmstudio = { reachable: false, base: localBase, error: (e && e.message) || String(e) }; }

  const blenderPath = (cfg.apps && cfg.apps.blender) || null;
  let blenderPresent = false;
  try { blenderPresent = !!(blenderPath && fs.existsSync(blenderPath)); } catch {}
  const blender = { present: blenderPresent, path: blenderPath };

  return { completed, node, comfyui, claudeCli, codexCli, keys, brain, seats, lmstudio, blender };
}

module.exports = { meshyI2dEvents, meshyI2dBusy, meshyI2dStatus, meshyI2dCancel, meshyImageTo3d, scrubMeshy, savedRendersFrom, consumeRefTile, parseRefTile, applyRefTile, seatContext, estTokens, _clearSeatContextCache, remeshEvents, remeshBusy, remeshStatus, makeVideo, videoGate, scrubFalKey, videoEvents, videoBusy, videoStatus, videoCancel, _videoStore: videoStore, assetFaces, _clearMaybeCharged: () => { remeshStore.clear(); }, _remeshStore: remeshStore, _setStagingBase, MCP_FORCE_CHECKPOINT, blenderRunWith, runTurn, toolStepLine, persistTurn, runOneTool, toolResultFailed, runConfig, verdictOf, callClaude, _callOrchestrator: callClaude, stepTimeoutMs, callBlender, loadConfig, saveConfig, ensureConfig, loadHistory, saveHistory, loadState, saveState, loadSceneCache, saveSceneCache, listStagedFiles, listBrushesData, listMaterialsData, loadLibraryLabels, TOOLS, SYSTEM_PROMPT, buildSystemPrompt, tsTailDebugLog, runTroubleshootTurn, parseToolCallStrict, TOOL_RESULT_NUDGE, draftPaletteCategory, inferWorkflowMap, claudeCliCheck, onboardingStatus, listLmStudioModels };
