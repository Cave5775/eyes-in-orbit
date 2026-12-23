import * as THREE from 'three';
import {
  DEG, EARTH, bodyOf, fixedToGeodetic, geodeticToFixed, gmstRad, isBodyEntity, sunDirectionEci, sunPositionEci,
  type EntityRecord, type IssArrays, type IssFix, type Launch, type Omm, type RoverTraverse,
} from '@eio/core';
import { mmgisTileUrlFor, type MmgisLayer } from '@eio/core';
import { listedParent } from '../lib/listed-parent';
import type { Api } from '../api/types';
import type { PickedOrbit } from '../lib/minor-planets';
import { MINOR_PLANET_PROBE, MinorPlanetLayer } from './minor-planets';
import { modelViewDirection } from '../lib/attitude';
import { bodyPickScan, gatherWithBodies } from '../lib/body-scene';
import { mapRetryDelayMs, selectedBodyEntityId } from '../lib/body-textures';
import { DIM } from '../lib/dim';
import { orbitPeriodSec } from '../lib/orbit';
import { orbitLines, type OrbitRole } from '../lib/orbit-lines';
import { focusTarget } from '../lib/focus-target';
import { isSurfaceFixed, viewClass } from '../lib/view-class';
import { EARTH_CENTRE, centreLabel, distanceFromCentre, isEarthCentre, type Centre } from '../lib/frame';
import { refDisplay, refMinDistKm, refViewDistKm } from '../lib/ref-body';
import { CAMERA_NEAR_KM, NORTH_UP_AZ, MIN_ALT_KM, MIN_TARGET_DIST_KM, EARTH_BODY, altitudeOf, boundingSphere, fitAngles, fitDistanceClamped, moveOnSphere, settleView, surfaceFitDistance, viewAnglesFor, type SurfaceBody, type SurfaceFrame, type V3 } from '../lib/camera';
import { loadSurfacePref, shouldAutoSurface, surfaceBodyFor } from '../lib/surface';
import { firstBodyHit, groundPointWorld, hasSurface, surfaceBodyFromAxes, worldToGround } from '../lib/surface-body';
import { FP_FOV_START, clampFov, clampFpEl, firstPersonLookDir, firstPersonStart, focusActionInFirstPerson, releaseHold, selectionEndsFirstPerson, type FirstPersonSaved } from '../lib/first-person';
import { dirToAzEl } from '../lib/sky-pose';
import { colorKeyOf, isIss, isSgp4, type ColorKey } from '../lib/entity';
import { NO_CTX, NO_QUERY, classify, isDrawn, queryActive, type Class, type Ctx, type Query } from '../lib/query';
import { OccluderSet } from '../lib/occlusion';
import { liftNearSurface } from '../lib/paths';
import { POPUP_MAX, SHOW_EXEMPT, SHOW_EXEMPT_MIN, pickMeta, type PickExtra, type PickSource } from '../lib/pick';
import { discGroups, hiddenByDisc, type DiscGroup, type GroupStats } from '../lib/disc-hide';
import { bodyInScope, focusBodyOf, inScope, inView, scopeBodies, type FocusCandidate, type ScopeMode } from '../lib/scope';
import { SCOPE_CHUNK, markSpecials, scanScope, type ScopeScanInput } from '../lib/scope-scan';
import { BUCKETS, LABEL_SCAN_KEEP, LabelPlanner, apparentRadiusPx, bodyLabelOpacity, labelHome, labelText, selectNearest, type LabelClass, type PlannedLabel } from '../lib/labels';
import type { FocusRequest } from '../state/store';
import { clock, graph } from '../state/runtime';
import { useDevOptions } from '../state/dev-options';
import { smoothParams, type SmoothParams } from '../lib/smoothing';
import { OrbitRig } from './controls';
import { createAtmosphereMaterial, createEarthMaterial, createPointMaterial, createStarMaterial, setOccluderUniforms, SHADING } from './materials';
import { GLYPH_ID, POINT_SIZE, readPalette, type Palette } from './palette';
import type { DetailView } from '../lib/earth-detail';
import { CelestialLayer } from './celestial';
import { bodyTextureLoader, closeImage, decodeBodyTexture, releaseTexture } from './body-texture-load';
import { EarthDetail, type DetailStats } from './earth-detail';
import type { TileData, TileRef } from '../engine/tiles';
import { SurfacePatch, type PatchStats } from './surface-patch';
import { EntityOverlay } from './overlays';
import { PathOverlay, TraverseOverlay, type PathStatus } from './PathOverlay';
import { bodyAxes, closeUpDirection, closeUpDistance, localAngles, reachFrom, siteBasis, traverseFixed, type BodyAxes } from '../lib/traverse';
import { nearestOnPath, type PathHit } from '../lib/path-pick';
import { PropagatorClient } from './propagator-client';
import { RelPositions, RenderFrame } from './relative';
import { ModelLayer, type ModelFrame } from './models/ModelLayer';
import { perf } from '../lib/perf';
import { IssArrayTracker, arraySources, issJoints, type ArraySources, type IssJoints } from '../lib/arrays';

// Colours and sizes are authored in display space; skip three's linear workflow.
THREE.ColorManagement.enabled = false;

let reducedMotionQuery: MediaQueryList | null | undefined;
/** The user's `prefers-reduced-motion: reduce` (read live from one cached media query; false where there is no window). */
function prefersReducedMotion(): boolean {
  if (reducedMotionQuery === undefined) reducedMotionQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  return reducedMotionQuery?.matches === true;
}

const RE = EARTH.radiusKm;
/** a launch vehicle, stage or capsule is "in flight" (exempt from the small-disc hiding) once it is this high above the Earth's surface, km; on the pad it hides like the rest */
const IN_FLIGHT_KM = 10;
const PICK_RADIUS_PX = 11;
/** FIT never frames a smaller sphere than this: the camera cannot come closer than MIN_ALT_KM to the ground anyway, km. */
const MIN_FIT_RADIUS_KM = 1.5;
const FIT_MARGIN = 1.3;
/** Render camera clip planes. The scene uses a logarithmic depth buffer, so these only bound what is clipped, not depth precision. */
const NEAR_KM = CAMERA_NEAR_KM;
const FAR_KM = 1e13;

export interface PathLabel {
  text: string;
  /** CSS pixels inside the scene container */
  x: number;
  y: number;
}

/** What `SceneController.earthBaseMap` reports. */
export interface EarthBaseMap {
  widthPx: number;
  /** km per texel along the equator (circumference / width) */
  kmPerTexel: number;
  /** the 2048 px stand-in, not yet the full map */
  preview: boolean;
}

export interface SceneCallbacks {
  onPick(id: string): void;
  onHover(h: { id: string; x: number; y: number } | null): void;
  /**
   * A click found more than one object within the cluster radius (lib/pick.ts): ids highest in the hierarchy first, then
   * newest (the first is what a plain click would have selected), `total` counts all of them (the list is capped), x/y are
   * the cursor in CSS px inside the scene container. Several drawn bodies under the cursor (an Earth and a Moon dot) list
   * here too. Zoomed out, objects over a small distant body are not drawn nor pickable, so such a click finds the body alone
   * and calls onPick. onPick is not called for a click that opens the list.
   */
  onPickMany?(ids: string[], total: number, x: number, y: number): void;
  /** A click on empty space hit a point of the minor planet cloud (MPC MPCORB): its orbit, to become a lightweight entity and be selected through `selectObject`. */
  onPickMinorPlanet?(orbit: PickedOrbit): void;
  /**
   * The cursor is on the selected launch's drawn trajectory (a planned flight with real sample times) and nothing above it
   * in the pick order is: `tMs` is the sim time of the nearest point of the line, `x`/`y` the cursor and `sx`/`sy` that point,
   * CSS px inside the scene container. Called while it holds (the cursor moves), once with null when it ends.
   */
  onPathHover?(h: { id: string; tMs: number; x: number; y: number; sx: number; sy: number } | null): void;
  /** A click landed on that trajectory (and on no object, popup or body above it): the caller seeks the clock to `tMs`. */
  onPathSeek?(h: { id: string; tMs: number }): void;
  /** Screen positions of the selected path's phase boundaries (called each frame while there are any, once more to clear). */
  onPathLabels?(labels: PathLabel[]): void;
  /**
   * The object labels to show this frame (lib/labels.ts): the first `n` entries of `labels`, top-left box corners in CSS px.
   * The array is reused between calls, so consume it synchronously. Called every frame while labels are on, and once with n = 0 when they go off.
   */
  onLabels?(labels: readonly PlannedLabel[], n: number): void;
  /** The scene changed follow mode by itself (FIT leaves the followed object). */
  onFollowChange?(follow: boolean): void;
  onSurfaceChange?(on: boolean): void;
  /** S / Surface changed the surface-view default; the page remembers it. */
  onSurfacePrefChange?(on: boolean): void;
  /** The first-person view started (the observatory's id) or ended (null), see `SceneController.lookFrom`. */
  onFirstPersonChange?(id: string | null): void;
  /** Address of a Mars map tile (scene/surface-patch.ts), or null when there is none; default the server route. */
  tileUrl?(layer: MmgisLayer, z: number, x: number, y: number): string | null;
  /** Bytes of a close-up tile (Earth GIBS, Mars MMGIS) from the data engine's store; without it the images load straight from NASA. */
  tileBytes?(ref: TileRef): Promise<TileData>;
  /** The bytes of a body's map (Api `bodyTexture`: `EARTH`, `MOON`, `MARS`, ...), or null; without it every body keeps its procedural look. */
  bodyTexture?(bodyId: string, preview?: boolean): Promise<ArrayBuffer | null>;
}

/** What the page tells the scene about the query and the selection (see `SceneController.setView`). */
export interface SceneViewState {
  query: Query;
  /** the ids the query's text matches (null without text) */
  text: ReadonlySet<string> | null;
  selectedId: string | null;
  /** the objects related to the selection: never hidden, filtered out nor scoped out */
  related: Iterable<string>;
  highlight: boolean;
}

/** How a point is drawn: not at all, dimmed or enlarged by HIGHLIGHT, or as usual. */
type Look = 'show' | 'hide' | 'dim' | 'boost';

export interface SceneStats {
  fps: number;
  distKm: number;
  /** camera height above the ellipsoid */
  altKm: number;
  satCount: number;
  dynCount: number;
  /** streamed close-up imagery over the base map: the tile level and how many of its tiles have arrived (null: not active) */
  detail: DetailStats | null;
  detailEnabled: boolean;
  /** surface-aligned camera mode */
  surface: boolean;
  /** first-person view (the camera stands at an observatory): which one, the view direction (az: compass bearing, rad; el: rad) and the field of view; null when off */
  firstPerson: { id: string; name: string; az: number; el: number; fovDeg: number } | null;
  /** selected path: window relative to now (ms, negative = past) */
  path: { pastMs: number; futureMs: number } | null;
  /** scope policy: objects drawn (in scope, not filtered out, in view, not behind the Earth) out of all that have a position */
  /** `focus`: registry id of the body whose system is in scope (lib/scope.ts) */
  scope: { mode: ScopeMode; rendered: number; total: number; focus: string };
  /** frame of reference (docs/frames.md): its short label (`Moon`, an entity's name), whether it is the Earth, and the lock */
  frame: { label: string; isDefault: boolean; locked: boolean };
  /** ids of entities whose 3D model is drawn this frame (camera within the model's LOD distance) */
  models: string[];
  /** ISS array pose in use while the ISS model is drawn: the source of each part and the joint angles (rad) */
  arrays: { sources: ArraySources; joints: IssJoints | null } | null;
}

/** A rectangle of the canvas, CSS px. */
export interface StageRect { x: number; y: number; w: number; h: number }
/** Time constant of the glide to a new stage, s. */
const STAGE_TAU_S = 0.16;
/** Length of the opening turn of the Earth, ms. */
const INTRO_MS = 2600;

/** What the surface-aligned camera is centred on: an entity, or a fixed point over the ground (`alt` km above the ellipsoid, 0 on it). */
type SurfaceSource = { kind: 'entity'; id: string } | { kind: 'latlon'; lat: number; lon: number; alt?: number };

/** Elevation of the surface camera on entry and after a fit, radians above the local horizon. */
const SURFACE_EL = 0.35;
/** Camera distance of the surface view of a ground point (a focused pad, the point under the view), km. */
const SURFACE_POINT_DIST_KM = 300;

interface PointSet {
  geo: THREE.BufferGeometry;
  points: THREE.Points;
  /** float64 world positions plus the camera-relative GPU copy */
  pos: RelPositions;
  color: THREE.BufferAttribute;
  size: THREE.BufferAttribute;
  glyph: THREE.BufferAttribute;
  /** 0/1/2 per point: scope policy (0: out of scope, not drawn nor pickable); 2 = in scope and exempt from the small-disc hiding (lib/disc-hide.ts) */
  show: THREE.BufferAttribute;
}

/** One scope cycle in progress: the sets still to scan (with their captured inputs), the position in them and the tallies so far. */
interface ScopeCycle {
  phase: number;
  at: number;
  total: number;
  rendered: number;
  sets: { set: PointSet; n: number; input: ScopeScanInput }[];
}

/** `exempt`: the whole set is drawn whatever lies under it (the highlight set): aShow starts at 2 (`SHOW_EXEMPT`). */
function makePointSet(n: number, material: THREE.Material, world?: Float64Array, fixed = false, exempt = false): PointSet {
  const geo = new THREE.BufferGeometry();
  const pos = new RelPositions(world ?? n, fixed);
  const color = new THREE.BufferAttribute(new Float32Array(n * 3), 3);
  const size = new THREE.BufferAttribute(new Float32Array(n), 1);
  const glyph = new THREE.BufferAttribute(new Float32Array(n), 1);
  const show = new THREE.BufferAttribute(new Float32Array(n).fill(exempt ? SHOW_EXEMPT : 1), 1);
  size.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', pos.attr);
  geo.setAttribute('aColor', color);
  geo.setAttribute('aSize', size);
  geo.setAttribute('aGlyph', glyph);
  geo.setAttribute('aShow', show);
  const points = new THREE.Points(geo, material);
  points.frustumCulled = false;
  return { geo, points, pos, color, size, glyph, show };
}

/** Distance (km) and angles at which a fly-to settles for a target at world position `p`. */
function viewFor(p: THREE.Vector3, centre?: V3): { dist: number; az: number; el: number } {
  return settleView([p.x, p.y, p.z], centre);
}

export class SceneController {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  /** The logical camera: float64 world position, driven by the rig, used for all CPU-side maths. */
  private camera = new THREE.PerspectiveCamera(45, 1, NEAR_KM, FAR_KM);
  /** What is actually rendered: same orientation and lens, but at the origin (floating origin, see `lib/floating-origin.ts`). */
  private rcam = new THREE.PerspectiveCamera(45, 1, NEAR_KM, FAR_KM);
  private frameInfo = new RenderFrame();
  /** the occluders of this frame (every drawn body, lib/occlusion.ts): the point shader's uniforms and `occ` read the same slots, rebuilt in `prepareRender` */
  readonly occluders = new OccluderSet();
  /** is the camera-relative point behind a drawn body (the Earth, the Moon, the Sun, Mars, ...)? CPU twin of the point shader's test */
  private readonly occ = this.occluders.hides;
  /** cones of the small, far bodies that hide the non-exempt points over them (lib/disc-hide.ts), rebuilt every frame in `prepareRender` */
  private discCones: DiscGroup[] = discGroups([], 45, 1);
  /** cone slots in use and candidates without a slot in the last frame (debug; the occluders' are `occluders.count` / `overflow`) */
  readonly coneStats: GroupStats = { used: 0, overflow: 0 };
  private rig: OrbitRig;
  private palette: Palette;
  private sun = new THREE.Vector3(1, 0, 0);
  private earthGroup = new THREE.Group();
  private atmo: THREE.Mesh;
  private celestial: CelestialLayer;
  /** ids of the body entities (`body-moon`): these are drawn by the CelestialLayer, not as points */
  private bodyIds = new Set<string>();
  /** frame of reference (an entity id): paths, trails and orbit lines are sampled relative to this centre (set by `setFrame`, independent of the camera) */
  private frameCentre: Centre = EARTH_CENTRE;
  private frameLocked = false;
  private earthMat: THREE.ShaderMaterial;
  private detail!: EarthDetail;
  private lastDetailAt = 0;
  private detailDir = new THREE.Vector3();
  /** NASA's rover-map mosaics laid on Mars near Jezero and Gale (scene/surface-patch.ts), placed like the traverse */
  private patch: SurfacePatch;
  private patchDir = new THREE.Vector3();
  private stars: THREE.Points;
  private pointMat: THREE.ShaderMaterial;
  /** the minor planet point cloud (scene/minor-planets.ts) */
  private minor!: MinorPlanetLayer;
  private sats: PointSet;
  private dyn: PointSet;
  private pads: PointSet;
  private hi: PointSet;
  private dynIds: string[] = [];
  private dynIndex = new Map<string, number>();
  private dynBaseSize = new Float32Array(0);
  private satIndex = new Map<string, number>();
  private recs = new Map<string, EntityRecord>();
  private satSet = new Set<string>();
  private propagator = new PropagatorClient();
  private overlays = new Map<string, EntityOverlay>();
  /** the role of each overlay: the selected entity's trajectory or the dimmed orbit of one of its children (lib/orbit-lines.ts) */
  private overlayRoles = new Map<string, OrbitRole>();
  private pathOverlay: PathOverlay | null = null;
  private pathOverlayId: string | null = null;
  /** the trajectory under the cursor (hover highlight, cursor, tooltip); null when none */
  private pathHover: (PathHit & { id: string }) | null = null;
  private pathStatus: PathStatus = { active: false, frame: 'inertial', plan: null };
  /** the traverses the page has fetched (`setTraverse`), and the line of the selected rover's one (scene/PathOverlay.ts) */
  private traverses = new Map<string, RoverTraverse>();
  private traverseOverlay: TraverseOverlay | null = null;
  private selectedAtWall = 0;
  private hadPathLabels = false;
  // object labels (lib/labels.ts)
  private labelsOn = true;
  private hadLabels = false;
  private labelsDirty = true;
  private lastLabelScanAt = -Infinity;
  private readonly labelPlan = new LabelPlanner();
  private readonly labelM = new THREE.Matrix4();
  /** entities that ask for a label (`render.label`) and are not bodies; rebuilt after the catalogue changes */
  private labelFeatured: Set<string> | null = null;
  /** candidates found by the throttled scan: a point of the sat cloud or the dynamic set, projected again every frame */
  private labelCands: { sat: boolean; i: number; id: string; text: string; feat: boolean }[] = [];
  private labelCandN = 0;
  private labelKeys = new Float32Array(0);
  private labelIdx = new Int32Array(0);
  private readonly labelPick = new Int32Array(LABEL_SCAN_KEEP);
  private readonly labelCounts = new Int32Array(BUCKETS);
  /** per-frame inputs of `labelBody` (set by `updateLabels`) */
  private labelW = 0;
  private labelH = 0;
  /** the selected object has a position this frame (`updateHighlights`) */
  private selOk = false;
  private surfaceOn = false;
  /** first-person view: the observatory the camera stands at and the camera it replaced (restored on leaving) */
  private fp: { id: string; prev: FirstPersonSaved } | null = null;
  /** drawing is stopped (the Sky view covers the scene): no animation loop, and the ResizeObserver does not redraw */
  private paused = false;
  /** the Sky view holds the first-person view (see `setFirstPersonHold`) and the last camera request it kept back */
  private fpHold = false;
  private fpPending: FocusRequest | null = null;
  private surfaceSrc: SurfaceSource | null = null;
  /** the registry id of the body the surface view stands on (`surfaceBodyFor`: the subject's primary body) and its ground as of the last frame */
  private surfaceBodyId = 'EARTH';
  private sbody: SurfaceBody = EARTH_BODY;
  /** the body-fixed axes and ground of a non-Earth body at one sim time (cached per body: every reader of a frame, and the pan handlers, share one) */
  private readonly axesCache = new Map<string, { t: number; a: BodyAxes; ground: SurfaceBody }>();
  /** the sim time of the last frame: the surface view's body is read at this time everywhere, so the cache is shared */
  private frameT = 0;
  private readonly sbPoint: V3 = [0, 0, 0];
  /** the user's remembered choice: false after they switched the surface view off, which stops it coming on by itself */
  private surfaceAuto = loadSurfacePref();
  private smoothCamera = true;
  private globeDist = 24000;
  private focusLatLon: { lat: number; lon: number } | null = null;
  /** Earth-fixed point the free (unfollowed) camera target is pinned to after a FIT of ground-level objects */
  private groundLock: [number, number, number] | null = null;
  private launches: Launch[] = [];
  /** what the search field says (lib/query.ts) and the entities it never hides: the selection and what is related to it */
  private query: Query = NO_QUERY;
  private ctx: Ctx = NO_CTX;
  /** HIGHLIGHT: what the query (and the selection) does not pick is dimmed instead of hidden */
  private highlight = false;
  // scope policy (see lib/scope.ts)
  private scopeMode: ScopeMode = 'auto';
  /** 1 where an active filter lets the object through: never scoped out */
  private satKeep = new Uint8Array(0);
  private dynKeep = new Uint8Array(0);
  /** 1 = a launch vehicle, stage or capsule: drawn with aShow = 2 while in flight, never hidden over a small body's disc (set in `applyAppearance`, `refreshScope` checks the altitude) */
  private satExempt = new Uint8Array(0);
  private dynExempt = new Uint8Array(0);
  private scopeDirty = true;
  /** a scope cycle is running (it is sliced over frames, see `refreshScope`) */
  private scopeCycle: ScopeCycle | null = null;
  /** inputs changed while a cycle ran: start another straight after it */
  private scopePending = false;
  private scopeMatrix = new THREE.Matrix4();
  /** the focus body of the last scope cycle (for the HUD) */
  private scopeFocus = 'EARTH';
  /** `scopeBodies(scopeFocus)` and the body entities kept whatever the hierarchy, both from the last scope cycle */
  private scopeBodySet: ReadonlySet<string> = new Set(['EARTH', 'SUN']);
  private bodyKeep: ReadonlySet<string> = new Set();
  /** the per-frame body test of `celestial.applyScope` (bound: no closure per frame) */
  private readonly bodyScoped = (bodyId: string, entityId: string): boolean =>
    bodyInScope(bodyId, this.scopeBodySet, this.bodyKeep.has(entityId), this.scopeMode);
  private specialCache = new Map<PointSet, { ids: readonly string[]; n: number; key: string; out: Uint8Array }>();
  private lastScopeAt = -Infinity;
  private scopeCounts = { rendered: 0, total: 0 };
  /** 3D models of entities with `render.model`, drawn camera-relative while the camera is near them (scene/models/) */
  private models: ModelLayer;
  private modelFrame: ModelFrame;
  /** ISS array telemetry (SARJ / attitude from the feed), smoothed between its 1 Hz samples */
  private issTracker = new IssArrayTracker();
  private issSources: ArraySources = { sarj: 'STATIC', bga: 'STATIC', attitude: false };
  private issJointsNow: IssJoints | null = null;
  /** the focus entity the camera follows while `follow` (any entity, a body too; a followed model may be approached closer than a plain point) */
  private followId: string | null = null;
  private selectedId: string | null = null;
  private hoverId: string | null = null;
  /** object the choice popup has highlighted: drawn with the hover ring, and hover from the mouse is suspended meanwhile */
  private previewId: string | null = null;
  private issFix: IssFix | undefined;
  /** world position of the followed thing at sim time `t` */
  private followFn: ((out: THREE.Vector3, t: number) => boolean) | null = null;
  /** the selected entity that has no position at the sim time, while the camera shows its parent instead (null: none) */
  private untrackedId: string | null = null;
  private follow = false;
  private freeTarget = new THREE.Vector3();
  private anchor = new THREE.Vector3();
  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();
  private mouse: { x: number; y: number } | null = null;
  private down: { x: number; y: number; t: number } | null = null;
  private lastPickAt = 0;
  private fps = 60;
  private lastFrame = performance.now();
  private disposed = false;
  private earthRetry: ReturnType<typeof setTimeout> | undefined;
  private earthFailures = 0;
  private earthMap: EarthBaseMap | null = null;
  /** the animation loop is running (resize may redraw synchronously) */
  private started = false;
  private ro: ResizeObserver;
  /** the uncovered part of the canvas: as drawn now, and as asked for (`setStage`; null: the whole canvas) */
  private stage: StageRect = { x: 0, y: 0, w: 1, h: 1 };
  private stageGoal: StageRect | null = null;
  private stageAt = performance.now();
  private cleanup: (() => void)[] = [];

  constructor(private container: HTMLElement, private cb: SceneCallbacks) {
    this.palette = readPalette();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // logarithmic depth: float depth precision is uniform in log(distance), so ground markers, trajectories and the Earth
    // keep their order from a 3 km altitude hover out to deep space without a per-frame near/far dance
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance', logarithmicDepthBuffer: true });
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setClearColor(this.palette.bg, 1);
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.className = 'scene-canvas';

    this.camera.up.set(0, 0, 1);
    this.rig = new OrbitRig(this.camera, this.renderer.domElement);
    this.rig.viewHeight = () => this.stage.h;
    this.rig.onGroundPan = (east, north, frame) => this.panSurface(east, north, frame);
    // eased input: off while drawing is paused (the Sky view owns the input then), under the Settings toggle, tuned by the developer options
    // the parameters object is rebuilt only when an option value or the reduced-motion preference changed, not per frame
    let cachedValues: unknown = null, cachedReduced = false, cachedParams: SmoothParams | null = null;
    this.rig.smoothing = () => {
      if (!this.smoothCamera || this.paused) return null;
      const values = useDevOptions.getState().values, reduced = prefersReducedMotion();
      if (!cachedParams || values !== cachedValues || reduced !== cachedReduced) {
        cachedParams = smoothParams(values, reduced);
        cachedValues = values;
        cachedReduced = reduced;
      }
      return cachedParams;
    };
    const sun0 = sunDirectionEci(clock.now());
    this.rig.az = Math.atan2(sun0[1], sun0[0]) + 0.5;
    this.rig.el = 0.35;

    this.pointMat = createPointMaterial(dpr);
    this.minor = new MinorPlanetLayer(this.scene, this.pointMat.uniforms, dpr);

    // stars follow the camera (they sit on the unit sphere around the render origin) and are pinned to the far plane
    const NSTAR = 2600;
    let seed = 0x9e3779b9; // fixed seed (mulberry32): the same sky on every load
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let z = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
      return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
    };
    const sp = new Float32Array(NSTAR * 3), ss = new Float32Array(NSTAR), sb = new Float32Array(NSTAR);
    for (let i = 0; i < NSTAR; i++) {
      const u = rnd() * 2 - 1, th = rnd() * Math.PI * 2, s = Math.sqrt(1 - u * u);
      sp.set([s * Math.cos(th), s * Math.sin(th), u], i * 3);
      ss[i] = 0.8 + rnd() * 1.6;
      sb[i] = 0.25 + rnd() * 0.75;
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
    sg.setAttribute('aSize', new THREE.BufferAttribute(ss, 1));
    sg.setAttribute('aBright', new THREE.BufferAttribute(sb, 1));
    this.stars = new THREE.Points(sg, createStarMaterial(dpr));
    this.stars.renderOrder = -10;
    this.stars.frustumCulled = false;
    this.scene.add(this.stars);

    // Earth: geometry is rotated so local axes are ECEF (z = north, +x = prime meridian); the group turns by GMST and is
    // positioned at minus the camera (floating origin). 512 x 256: facet sag stays near 0.12 km, so the surface the
    // markers stand on is the true ellipsoid to within a hundred metres.
    const eg = new THREE.SphereGeometry(RE, 512, 256);
    eg.rotateX(Math.PI / 2);
    this.earthMat = createEarthMaterial(this.sun, null);
    this.detail = new EarthDetail(Math.min(8, this.renderer.capabilities.getMaxAnisotropy()), this.cb.tileBytes ?? null);
    this.earthMat.uniforms.uDetail.value = this.detail.texture;
    this.earthMat.uniforms.uDetailBox.value = this.detail.box;
    const earth = new THREE.Mesh(eg, this.earthMat);
    earth.scale.z = 1 - EARTH.flattening;
    this.earthGroup.add(earth, this.buildGraticule());
    this.scene.add(this.earthGroup);
    this.loadEarthTexture();

    this.atmo = new THREE.Mesh(new THREE.SphereGeometry(RE * 1.02, 96, 64), createAtmosphereMaterial(this.sun));
    this.atmo.renderOrder = 1;
    this.scene.add(this.atmo);
    this.celestial = new CelestialLayer(this.scene, this.sun, {
      maxTextureSize: () => this.renderer.capabilities.maxTextureSize,
      maxAnisotropy: () => this.renderer.capabilities.getMaxAnisotropy(),
      pointMaterial: this.pointMat,
      loadTexture: bodyTextureLoader((id) => this.cb.bodyTexture?.(id) ?? Promise.resolve(null)),
    });
    this.patch = new SurfacePatch(this.scene, (l, z, x, y) => (this.cb.tileUrl ? this.cb.tileUrl(l, z, x, y) : mmgisTileUrlFor(l, z, x, y)), Math.min(8, this.renderer.capabilities.getMaxAnisotropy()), this.cb.tileBytes ?? null);

    this.sats = makePointSet(0, this.pointMat);
    this.dyn = makePointSet(0, this.pointMat);
    this.pads = makePointSet(0, this.pointMat, undefined, true);
    this.hi = makePointSet(4, this.pointMat, undefined, false, true);
    for (const set of [this.sats, this.dyn, this.pads, this.hi]) this.scene.add(set.points);
    this.sats.points.renderOrder = this.dyn.points.renderOrder = 5;
    this.pads.points.renderOrder = 4;
    this.hi.points.renderOrder = 6;

    this.models = new ModelLayer(this.scene);
    this.modelFrame = this.makeModelFrame();

    this.propagator.onLayout = (ids) => this.onLayout(ids);
    this.propagator.setClock(clock.snapshot());
    this.cleanup.push(clock.subscribe((s) => this.propagator.setClock(s)));

    this.attachPointerHandlers(this.renderer.domElement);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    this.started = true;
    this.renderer.setAnimationLoop(() => this.frame());
  }

  // ------------------------------------------------------------------ inputs from the app

  /** Reconcile with the entity catalog: new/changed SGP4 records go to the worker, the rest to the main-thread graph. */
  setEntities(map: ReadonlyMap<string, EntityRecord>): void {
    const t0 = perf.on ? performance.now() : 0;
    this.reconcile(map);
    if (perf.on) {
      perf.time('sceneEntities', performance.now() - t0);
      perf.entities = this.recs.size;
      perf.satellites = this.satSet.size;
    }
  }

  /** Full reconcile: what differs from the scene's records, found by walking the whole catalogue. */
  private reconcile(map: ReadonlyMap<string, EntityRecord>): void {
    const changed: EntityRecord[] = [];
    for (const rec of map.values()) if (this.recs.get(rec.id) !== rec) changed.push(rec);
    const removed: string[] = [];
    for (const id of this.recs.keys()) if (!map.has(id)) removed.push(id);
    this.applyChanges(changed, removed, true);
  }

  /**
   * Apply records that changed since the scene last saw the catalogue (a push, one more page of a load): cost follows the
   * number of records, not the size of the catalogue. The store says what changed (`entityChange`); when the scene cannot
   * trust that it saw the previous catalogue it takes `setEntities` instead. No removals here: those go through the full path.
   */
  applyEntityDelta(records: readonly EntityRecord[]): void {
    const t0 = perf.on ? performance.now() : 0;
    const changed = records.filter((r) => this.recs.get(r.id) !== r);
    if (changed.length) this.applyChanges(changed, [], false);
    if (perf.on) {
      perf.time('sceneEntities', performance.now() - t0);
      perf.entities = this.recs.size;
      perf.satellites = this.satSet.size;
    }
  }

  /**
   * The one place records enter or leave the scene. `full`: the caller walked the whole catalogue, so the whole-catalogue passes
   * (the 3D model entries, the appearance of every point) run too; a delta repaints only the points of the changed records, unless
   * the point sets themselves change (a record joins or leaves the dynamic set, a body or an SGP4 record appears or goes: the
   * worker then sends a new layout, which repaints everything).
   */
  private applyChanges(changed: readonly EntityRecord[], removed: readonly string[], full: boolean): void {
    const upserts: { id: string; omm: Omm }[] = [];
    const gone: string[] = [];
    let dynChanged = false;
    let bodiesChanged = false;
    for (const rec of changed) {
      const prev = this.recs.get(rec.id);
      this.recs.set(rec.id, rec);
      if (prev && isBodyEntity(prev) && !isBodyEntity(rec)) {
        this.bodyIds.delete(rec.id);
        bodiesChanged = true;
      }
      if (isBodyEntity(rec)) {
        // a celestial body: drawn by the CelestialLayer, never a point; in the graph so worldPos, the frame and the orbit line work
        this.bodyIds.add(rec.id);
        if (prev && !isBodyEntity(prev)) {
          if (isSgp4(prev)) gone.push(rec.id);
          dynChanged = true;
        }
        this.satSet.delete(rec.id);
        graph.upsert(rec);
        bodiesChanged = true;
      } else if (rec.provider?.type === 'sgp4') {
        upserts.push({ id: rec.id, omm: rec.provider.omm });
        this.satSet.add(rec.id);
        if (prev && !isSgp4(prev)) dynChanged = true;
        graph.remove(rec.id); // re-added (refreshOrbitLines) only if selected or a child orbit drawn with the selection
      } else {
        if (prev && isSgp4(prev)) {
          gone.push(rec.id);
          dynChanged = true;
        }
        this.satSet.delete(rec.id);
        graph.upsert(rec);
        // the dynamic point set is rebuilt only when this record joins it or leaves it; one already in it is just repainted
        if (!!rec.provider !== this.dynIndex.has(rec.id)) dynChanged = true;
      }
    }
    for (const id of removed) {
      this.recs.delete(id);
      graph.remove(id);
      if (this.satSet.delete(id)) gone.push(id);
      else if (this.bodyIds.delete(id)) bodiesChanged = true;
      else dynChanged = true;
    }
    this.pickMetaCache = null; // ranks and creation times for picking, rebuilt on the next click
    if (bodiesChanged) this.celestial.setBodies([...this.recs.values()].filter(isBodyEntity));
    this.propagator.remove(gone);
    this.propagator.upsert(upserts);
    if (full) {
      // entities with a registered 3D model need an exact main-thread state even when SGP4 (the worker only fills the cloud)
      this.models.setEntities(this.recs.values());
      for (const rec of this.recs.values()) if (this.models.has(rec.id)) graph.upsert(rec);
    } else {
      for (const rec of changed) {
        this.models.setEntity(rec);
        if (this.models.has(rec.id)) graph.upsert(rec);
      }
    }
    if (dynChanged) this.rebuildDyn();
    this.ensureCentreInGraph(); // an SGP4 record that was just replaced left the graph above; the frame centre must stay in it
    this.refreshOrbitLines();
    if (full || dynChanged || bodiesChanged || gone.length || removed.length) this.applyAppearance();
    else this.repaint(changed);
  }

  /**
   * THE view setter: the query, the ids its text matches, the selection with the objects related to it (parent, children, pad,
   * linked probes ...: never hidden, filtered out nor scoped out) and HIGHLIGHT arrive together, so the points are painted once.
   * The orbit lines are refreshed when the selection, the catalog or what the query shows changes.
   */
  setView(v: SceneViewState): void {
    const focus = new Set(v.related);
    if (v.selectedId) focus.add(v.selectedId);
    const old = this.ctx;
    const sameFocus = focus.size === old.focus.size && [...focus].every((id) => old.focus.has(id));
    const selChanged = v.selectedId !== this.selectedId;
    // the camera stands at an observatory that is no longer the selection: the first-person view ends and the camera is restored
    if (selChanged && this.fp && selectionEndsFirstPerson(this.fp.id, v.selectedId, this.fpHold)) this.leaveFirstPerson();
    if (!selChanged && sameFocus && v.query === this.query && v.text === (old.text ?? null) && v.highlight === this.highlight) return;
    this.query = v.query;
    this.highlight = v.highlight;
    this.ctx = { focus, text: v.text };
    if (selChanged) this.selectedAtWall = performance.now();
    this.selectedId = v.selectedId;
    this.refreshOrbitLines(); // a hidden group keeps no orbit line
    this.applyAppearance();
    this.scopeDirty = true;
    if (selChanged) {
      this.updatePadAppearance();
      // the surface camera was centred on the deselected object: nothing left to look at, back to the globe (a view already
      // let go of its object, by panning, has a point of its own and stays)
      if (!v.selectedId && this.surfaceOn && this.surfaceSrc?.kind === 'entity') this.setSurfaceMode(false);
    }
  }

  /** Turn the streamed close-up imagery on or off (off: the base map only, no tile requests). */
  /**
   * Sunlight shading (View > Sunlight shading): off lights every 3D object evenly, so the half turned away from the Sun shows
   * its texture too: the planet / moon / ring / atmosphere shaders through the shared uniform `SHADING` (no recompile), the
   * body and satellite models through their lights (lib/shading.ts; no eclipse dimming either).
   */
  setSunShading(on: boolean): void {
    SHADING.value = on ? 1 : 0;
    this.celestial.setShaded(on);
    this.models.setShaded(on);
  }

  /** The Mars surface patch as of the last frame (tiles drawn, textures, bytes): for the HUD and `window.__eio`. */
  get surfacePatchStats(): PatchStats {
    return this.patch.stats;
  }

  setDetailEnabled(on: boolean): void {
    this.detail.enabled = on;
    this.lastDetailAt = 0;
  }

  /** A few times a second: tell the detail layer where the camera is looking and how close. */
  private updateDetail(wall: number): void {
    if (wall - this.lastDetailAt < 250) return;
    this.lastDetailAt = wall;
    this.detail.update(this.detailView());
    this.earthMat.uniforms.uDetailOn.value = this.detail.on;
    this.earthMat.uniforms.uDetailFeather.value = this.detail.feather;
  }

  /** The surface point under the view centre (ray against the Earth sphere), its distance and the screen scale; null looking at space. */
  private detailView(): DetailView | null {
    const dir = this.camera.getWorldDirection(this.detailDir);
    const c = this.camera.position;
    const b = c.dot(dir);
    const disc = b * b - (c.lengthSq() - RE * RE);
    if (disc <= 0) return null;
    const t = -b - Math.sqrt(disc);
    if (t <= 0) return null;
    const g = -gmstRad(clock.now());
    const x = c.x + dir.x * t, y = c.y + dir.y * t, z = c.z + dir.z * t;
    const geo = fixedToGeodetic([x * Math.cos(g) - y * Math.sin(g), x * Math.sin(g) + y * Math.cos(g), z], EARTH);
    return {
      latDeg: geo.lat / DEG, lonDeg: geo.lon / DEG, groundDistKm: t, fovDeg: this.lensFov,
      viewportPx: this.renderer.domElement.height, aspect: this.lensAspect, baseKmPerTexel: this.earthMap?.kmPerTexel,
    };
  }

  /** Scope policy: `auto` draws only what is relevant to the camera focus, `all` draws everything the filters allow. */
  setScopeMode(mode: ScopeMode): void {
    this.scopeMode = mode;
    this.scopeDirty = true;
  }

  setLaunches(launches: Launch[]): void {
    this.launches = launches.filter((l) => l.pad);
    const n = this.launches.length;
    this.scene.remove(this.pads.points);
    this.pads.geo.dispose();
    // ECEF positions, rotated by the Earth's spin and re-based on the camera every frame
    this.pads = makePointSet(n, this.pointMat, undefined, true);
    this.pads.points.renderOrder = 4;
    this.scene.add(this.pads.points);
    this.launches.forEach((l, i) => {
      const p = geodeticToFixed({ lat: l.pad!.latitude * DEG, lon: l.pad!.longitude * DEG, alt: 0 }, EARTH);
      this.pads.pos.setXYZ(i, p[0], p[1], p[2]);
      this.pads.glyph.setX(i, GLYPH_ID.ring);
    });
    this.updatePadAppearance();
    this.scopeDirty = true;
  }

  setIssFix(fix: IssFix | undefined): void {
    this.issFix = fix;
  }

  /** Live ISS array telemetry; the model's SARJ and attitude follow it while fresh, verified and at live time. */
  setIssArrays(arrays: IssArrays | undefined): void {
    this.issTracker.push(arrays, Date.now());
  }

  /**
   * Frame of reference (state `frame` / `frameLocked`): trails and paths are sampled relative to `centre` (orbit lines are not: lib/orbit-lines.ts).
   * Independent of the camera; `focus({centre})` moves the camera. The overlays rebuild when the centre changes.
   */
  setFrame(centre: Centre, locked = false): void {
    const wasEarth = isEarthCentre(this.frameCentre);
    this.frameCentre = centre;
    this.frameLocked = locked;
    this.ensureCentreInGraph();
    // an object on the ground has a path only in a frame that moves (the selected path's eligibility depends on it)
    if (wasEarth !== isEarthCentre(centre)) this.refreshOrbitLines();
  }

  /** The centre entity needs a live provider in the graph to be looked up (the selection and hints are put there too). */
  private ensureCentreInGraph(): void {
    const rec = this.recs.get(this.frameCentre);
    if (rec && graph.get(rec.id) !== rec) graph.upsert(rec);
  }

  setFollow(follow: boolean): void {
    if (!follow && this.fp) this.leaveFirstPerson(); // letting go of the observatory: back to the globe view centred where we stood
    if (follow !== this.follow) this.groundLock = null;
    if (!follow && this.follow) {
      this.freeTarget.copy(this.rig.target).sub(this.rig.pan);
    }
    this.follow = follow;
    if (this.surfaceOn) {
      if (!follow && this.surfaceSrc?.kind === 'entity') this.freezeSurfaceSource();
      else if (follow && this.selectedId && this.recs.has(this.selectedId) && !this.bodyIds.has(this.selectedId)) this.surfaceSrc = { kind: 'entity', id: this.selectedId };
    }
  }

  /** The entity the camera is following now (the focus), if any. */
  /**
   * The body whose system the camera is in (lib/scope.ts `focusBodyOf`): the observatory of a first-person view, the object of
   * a surface view, the followed entity, the frame centre; a body is its own system, anything else belongs to its listed parent.
   */
  private focusBody(): string {
    const anchor = (id: string | null | undefined): FocusCandidate | undefined => {
      const rec = id ? this.recs.get(id) : undefined;
      return rec ? { body: bodyOf(rec), parent: listedParent(rec) } : undefined;
    };
    const surface = this.surfaceOn && this.surfaceSrc?.kind === 'entity' ? this.surfaceSrc.id : null;
    return focusBodyOf([anchor(this.fp?.id), anchor(surface), anchor(this.follow ? this.followId : null), anchor(this.frameCentre)]);
  }

  private followedRec(): EntityRecord | undefined {
    return this.follow && this.followId ? this.recs.get(this.followId) : undefined;
  }

  /** Registry id of the body the camera is following (a followed body entity), else undefined. Derived, so it can never be stale. */
  private followedBody(): string | undefined {
    const rec = this.followedRec();
    return rec && bodyOf(rec);
  }

  /**
   * One-shot camera request from the store (`selectObject`, `resetView`, `focusLaunch`): an entity (a body is one like any
   * other) is followed, a ground point is followed, neither is the home view (free camera over the Earth).
   */
  focus(req: FocusRequest): void {
    this.rig.stopInertia(); // a new selection (or the home view) starts from a still camera, unless the first-person view defers it below
    if (this.fp) {
      const act = focusActionInFirstPerson(this.fp.id, req, this.fpHold);
      if (act === 'ignore') return; // the observatory we stand at, again: nothing to do
      if (act === 'defer') { // held by the Sky view: nothing flies now, the last request runs when the hold is released
        this.fpPending = req;
        return;
      }
      this.leaveFirstPerson(); // another object, a ground point or the home view: the camera is restored first
    }
    this.groundLock = null;
    this.untrackedId = null;
    if (req.id) {
      const rec = this.recs.get(req.id);
      if (rec) this.focusEntity(rec, req);
    } else if (req.lat !== undefined && req.lon !== undefined) {
      const lat = req.lat * DEG, lon = req.lon * DEG;
      this.followId = null;
      this.focusLatLon = { lat, lon };
      this.followFn = (out, t) => {
        this.fixedToWorld(geodeticToFixed({ lat, lon, alt: 0 }, EARTH), out, t);
        return true;
      };
      if (this.surfaceOn) this.surfaceSrc = { kind: 'latlon', lat, lon };
      this.follow = true;
      if (!this.surfaceOn && this.followFn(this.tmp, clock.now())) this.rig.flyTo(viewFor(this.tmp));
      this.applyAutoSurface(req);
    } else {
      if (this.surfaceOn) this.setSurfaceMode(false);
      this.followFn = null;
      this.followId = null;
      this.focusLatLon = null;
      this.freeTarget.set(0, 0, 0);
      this.follow = false;
      this.rig.flyTo({ dist: Math.max(20000, Math.min(this.rig.dist, 60000)), az: this.rig.az, el: this.rig.el * 0.6 });
    }
  }

  /**
   * Centre the view on an entity and follow it (they move). A body: leave the surface view, pivot on it at the distance that
   * frames the whole body, and everything is seen relative to it. Any other entity: the usual fly-to and, near the Earth, the
   * surface orientation (`applyAutoSurface`, skipped for the internal refocuses that pass no request).
   */
  private focusEntity(rec: EntityRecord, req?: FocusRequest): void {
    // an untracked entity (no state at the sim time) shows its parent / primary body instead of dropping to the Earth view
    const tgt = focusTarget(rec, (i) => this.recs.get(i), (i) => this.worldPos(i, clock.now(), this.tmp));
    this.untrackedId = tgt.untracked ? rec.id : null;
    if (tgt.untracked) {
      const shown = this.recs.get(tgt.id);
      if (shown) {
        this.focusTracked(shown, req && { ...req, id: shown.id });
        return;
      }
    }
    this.focusTracked(rec, req);
  }

  /** The fly-to view of a tracked entity: an orbiter of another body, or a lander on one, is measured from that body (lib/view-class.ts). */
  private viewOf(rec: EntityRecord, p: THREE.Vector3): { dist: number; az: number; el: number } {
    const cls = viewClass(rec, p.length());
    return cls === 'orbiter' || cls === 'surface' ? viewFor(p, refDisplay(listedParent(rec), clock.now()).r) : viewFor(p);
  }

  private focusTracked(rec: EntityRecord, req?: FocusRequest): void {
    const id = rec.id;
    if (graph.get(id) !== rec) graph.upsert(rec);
    this.followId = id;
    this.focusLatLon = null;
    this.followFn = (out, t) => this.worldPos(id, t, out);
    this.follow = true;
    const body = bodyOf(rec);
    if (body !== undefined) {
      if (this.surfaceOn) this.setSurfaceMode(false);
      const sun = sunDirectionEci(clock.now());
      this.rig.flyTo({ dist: refViewDistKm(body), az: Math.atan2(sun[1], sun[0]) + 0.5, el: 0.35 });
      return;
    }
    if (this.surfaceOn) this.surfaceSrc = { kind: 'entity', id };
    else if (this.followFn(this.tmp, clock.now())) this.rig.flyTo(this.viewOf(rec, this.tmp));
    if (req) this.applyAutoSurface(req);
  }

  // ------------------------------------------------------------------ first-person view

  /** The observatory the camera stands at (first-person view), or null. */
  get firstPersonId(): string | null {
    return this.fp?.id ?? null;
  }

  /**
   * First-person view: the camera stands AT entity `id` (a ground site at eye height, a space telescope where it is now) and looks
   * outward in the site's local east/north/up frame; it replaces the Earth view (the rig's `firstPerson` mode, entered with the
   * usual mode transition). The entity is followed like any selection (an internal refocus: `nonce` 0 skips the auto surface view)
   * and its own point, ring, label and model are not drawn. `leaveFirstPerson` restores the camera and its field of view.
   * False when the entity has no position.
   */
  lookFrom(id: string): boolean {
    if (this.fp?.id === id) return true;
    const rec = this.recs.get(id);
    if (!rec || this.bodyIds.has(id) || !this.worldPos(id, clock.now(), this.tmp)) return false;
    const alt = altitudeOf([this.tmp.x, this.tmp.y, this.tmp.z]);
    this.leaveFirstPerson();
    if (this.surfaceOn) this.setSurfaceMode(false); // leaves a globe pose behind, which is what is restored later
    const prev: FirstPersonSaved = { dist: this.rig.dist, az: this.rig.az, el: this.rig.el, fov: this.camera.fov };
    if (!this.follow || this.followId !== id) {
      this.focus({ id, nonce: 0 });
      this.cb.onFollowChange?.(true);
    }
    const start = firstPersonStart(alt);
    this.fp = { id, prev };
    this.rig.switchMode('firstPerson');
    this.rig.az = start.az;
    this.rig.el = start.el;
    this.camera.fov = start.fov;
    this.camera.updateProjectionMatrix();
    this.applyAppearance(); // hides the observatory's own point
    this.cb.onFirstPersonChange?.(id);
    return true;
  }

  /**
   * Stop or restart drawing (the Sky view covers the scene completely while it is on). Paused: no animation loop and the resize
   * observer does not redraw; the camera, the clock and everything else keep their state. Leaving the first-person view always restarts it.
   */
  setPaused(on: boolean): void {
    if (this.disposed || on === this.paused) return;
    this.paused = on;
    if (on) {
      this.rig.stopInertia(); // leftover glide must not move the scene camera when drawing resumes (Sky view)
      this.renderer.setAnimationLoop(null);
    } else {
      this.lastFrame = performance.now();
      this.renderer.setAnimationLoop(() => this.frame());
    }
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /**
   * Where the first-person camera looks, for a sky viewer: `dir` the unit look direction and `up` the local vertical, both in the
   * Earth-inertial axes of the scene (equator and equinox of date, see docs/frames.md), the field of view (vertical) and the aspect,
   * and `settled` (the 1.5 s blend into the view has ended, so the camera really looks along `dir`). `dir` is the direction the view
   * ends at, so it is already right while the blend is still flying. Null when the first-person view is off or has not drawn a frame yet.
   */
  firstPersonPose(): { dir: V3; up: V3; vFovDeg: number; aspect: number; settled: boolean } | null {
    const f = this.rig.frame;
    if (!this.fp || !f) return null;
    return { dir: firstPersonLookDir(f, this.rig.az, clampFpEl(this.rig.el)), up: [f.u[0], f.u[1], f.u[2]], vFovDeg: this.camera.fov, aspect: this.camera.aspect, settled: !this.rig.flying };
  }

  /** Point the first-person camera along `dir` (Earth-inertial, any length) with vertical field of view `vFovDeg`; elevation and field are clamped as for dragging and the wheel. No-op outside the first-person view. */
  setFirstPersonLook(dir: V3, vFovDeg: number): void {
    const f = this.rig.frame;
    if (!this.fp || !f) return;
    const a = dirToAzEl(f, dir);
    this.rig.az = a.az;
    this.rig.el = clampFpEl(a.el);
    this.rig.stopInertia();
    this.camera.fov = clampFov(vFovDeg);
    this.camera.updateProjectionMatrix();
  }

  /**
   * HOLD the first-person view while the Sky view is entering or on: a selection no longer ends it and a camera request (the fly-to
   * of a selection) is kept for later instead of running, so a body marked on the sky map can be selected while the view stays
   * where it is. Releasing (`false`, also when the first-person view ends by any route) leaves a consistent state, see
   * `releaseHold` (lib/first-person.ts): still standing at the selected observatory: nothing; another selection: the view ends and
   * the camera goes to that selection as a plain selection would have. No effect outside the first-person view.
   */
  setFirstPersonHold(on: boolean): void {
    if (on) {
      if (this.fp) this.fpHold = true;
      return;
    }
    if (!this.fpHold) return;
    const pending = this.fpPending;
    this.fpHold = false;
    this.fpPending = null;
    if (!this.fp) return;
    const r = releaseHold(this.fp.id, this.selectedId, pending);
    if (!r.leave) return;
    this.leaveFirstPerson();
    if (r.focus) this.focus(r.focus);
  }

  /** End the first-person view (no-op when off): the field of view and the previous distance, azimuth and elevation come back, in the globe view. Always restarts drawing if it was paused. */
  leaveFirstPerson(): void {
    this.setPaused(false);
    const fp = this.fp;
    if (!fp) return;
    this.fp = null;
    this.fpHold = false;
    this.fpPending = null;
    this.camera.fov = fp.prev.fov || FP_FOV_START;
    this.camera.updateProjectionMatrix();
    this.rig.target.copy(this.camera.position); // an unfollowed globe view stays centred where we stood
    this.rig.switchMode('globe');
    this.rig.az = fp.prev.az;
    this.rig.el = fp.prev.el;
    this.rig.dist = fp.prev.dist;
    this.applyAppearance(); // the observatory's point is drawn again
    this.cb.onFirstPersonChange?.(null);
  }

  // ------------------------------------------------------------------ camera modes and fit

  get surfaceMode(): boolean {
    return this.surfaceOn;
  }

  /** The user's S / SURFACE: switch the view, and make it the default so the surface view neither comes back nor stays away by itself. */
  toggleSurface(): void {
    const on = !this.surfaceOn;
    this.setSurfaceMode(on);
    if (this.surfaceOn === on && this.surfaceAuto !== on) {
      this.surfaceAuto = on;
      this.cb.onSurfacePrefChange?.(on);
    }
  }

  /** Whether focusing an object near the Earth switches to the surface view. Applies from the next focus. */
  /** Re-read the page colours after a skin change: the clear colour and the accent follow the CSS (the category colours are shared by every skin). */
  refreshPalette(): void {
    this.palette = readPalette();
    this.renderer.setClearColor(this.palette.bg, 1);
  }

  setSurfaceAuto(on: boolean): void {
    this.surfaceAuto = on;
  }

  /** Settings, Camera: eased orbit, zoom and pan with inertia (see `OrbitRig.smoothing`). Turning it off applies what is still gliding at once. */
  setSmoothCamera(on: boolean): void {
    this.smoothCamera = on;
    if (!on) this.rig.stopInertia(true);
  }

  /**
   * The surface view works round any drawn body with a radius (not the Sun): the body is the subject's primary body or the frame
   * centre's (`surfaceBodyFor`, the one rule); the Earth's sphere is its ellipsoid, every other body's is `surfaceShape`'s sphere.
   */
  private frameBodyId(): string | null {
    const rec = this.recs.get(this.frameCentre);
    return (rec && bodyOf(rec)) ?? null;
  }

  /** The body the surface view stands on for `rec` (null: the free camera / a ground point): ONE rule, lib/surface.ts `surfaceBodyFor`. */
  private bodyForRec(rec: EntityRecord | null): string | null {
    const v = new THREE.Vector3();
    return surfaceBodyFor(rec, this.frameBodyId(), rec && this.worldPos(rec.id, clock.now(), v) ? v.length() : undefined);
  }

  /** The body the surface view would stand on now (the followed object's primary body, a followed body itself, a focused pad's Earth, else the frame's body); null: no ground. */
  private surfaceBodyIdNow(): string | null {
    if (this.follow && this.focusLatLon) return 'EARTH';
    const rec = this.followedRec();
    if (rec) return this.bodyForRec(rec);
    // a free camera: the body the view centre looks at, the frame's body only when it looks at none
    return this.bodyUnderView() ?? this.bodyForRec(null);
  }

  /** The registry id of the nearest drawn body with a ground that the view-centre ray hits (`celestial.bodies()`, the one list), or null. */
  private bodyUnderView(): string | null {
    const d = this.camera.getWorldDirection(new THREE.Vector3());
    const list: { id: string; c: V3; radiusKm: number }[] = [];
    for (const b of this.celestial.bodies()) {
      const rec = this.recs.get(b.entityId);
      const id = rec && bodyOf(rec);
      if (id && hasSurface(id)) list.push({ id, c: b.c, radiusKm: b.radiusKm });
    }
    const p = this.camera.position;
    return firstBodyHit([p.x, p.y, p.z], [d.x, d.y, d.z], list);
  }

  /** The sim time of the surface view's body: the last frame's (so the cache is shared), else now. */
  private surfT(): number {
    return this.frameT > 0 ? this.frameT : clock.now();
  }

  /** Body-fixed axes of a non-Earth body in the scene's axes at `t` (float64; cached for the frame). */
  private axesAt(id: string, t: number): BodyAxes | null {
    return this.cachedGround(id, t)?.a ?? null;
  }

  private cachedGround(id: string, t: number): { t: number; a: BodyAxes; ground: SurfaceBody } | null {
    const hit = this.axesCache.get(id);
    if (hit && hit.t === t) return hit;
    const a = bodyAxes(id, t);
    if (!a) {
      this.axesCache.delete(id);
      return null;
    }
    const entry = { t, a, ground: surfaceBodyFromAxes(id, a) };
    this.axesCache.set(id, entry);
    return entry;
  }

  /** The ground of a body at `t`: the Earth's fixed one, or any other body's from its axes (lib/surface-body.ts); null with no state. */
  private groundOf(id: string, t: number): SurfaceBody | null {
    if (id === 'EARTH') return EARTH_BODY;
    return this.cachedGround(id, t)?.ground ?? null;
  }

  /** Make `id` the surface body and read its ground at `t`; the rig gets it too (the vertical, north and the floor refer to it). */
  private refreshSurfaceBody(id: string, t: number): void {
    this.surfaceBodyId = id;
    this.sbody = this.groundOf(id, t) ?? this.sbody;
    this.rig.surfaceBody = this.sbody;
  }

  /**
   * Surface-aligned camera: centred on the selected object, a launch pad being focused or the point under the view
   * centre, with the local vertical up and north-up, so the horizon is level and the Earth blocks the stars below it.
   * Leaving flies back to the globe view of the same place.
   */
  setSurfaceMode(on: boolean): void {
    if (on === this.surfaceOn || this.fp) return; // the first-person view has no surface mode
    if (on) {
      const bid = this.surfaceBodyIdNow();
      if (!bid || !this.groundOf(bid, this.surfT())) return;
      this.refreshSurfaceBody(bid, this.surfT());
      const src = this.pickSurfaceSource();
      if (!src) return;
      this.globeDist = this.rig.dist;
      this.surfaceSrc = src;
      const dist = this.surfaceDist(src);
      this.rig.switchMode('surface');
      this.rig.az = NORTH_UP_AZ;
      this.rig.el = SURFACE_EL;
      this.rig.dist = dist;
      this.surfaceOn = true;
    } else {
      // globe view of the same place: from outside along the ground point's direction, at the globe distance we left
      const t = this.rig.target;
      const c = this.sbody.c;
      const look = viewAnglesFor([t.x - c[0], t.y - c[1], t.z - c[2]], 1);
      const followed = this.follow && !!this.followFn && this.followFn(this.anchor, clock.now());
      const fr = this.followedRec();
      this.rig.switchMode('globe');
      if (look) {
        this.rig.az = look.az;
        this.rig.el = look.el;
      }
      this.rig.dist = followed ? (fr ? this.viewOf(fr, this.anchor) : viewFor(this.anchor)).dist : this.surfaceBodyId === 'EARTH' ? Math.max(this.globeDist, 20000) : refViewDistKm(this.surfaceBodyId);
      this.surfaceOn = false;
      this.surfaceSrc = null;
    }
    this.cb.onSurfaceChange?.(this.surfaceOn);
  }

  /**
   * Frame a set of entities: bounding sphere of their current display positions (plus `points` on the ground and,
   * for the selected entity, its drawn path), camera distance from the FOV, smooth fly-to. Leaves follow mode.
   * Returns false when none of the ids has a position.
   */
  fitEntities(ids: string[], opts: { points?: { latDeg: number; lonDeg: number }[]; includePath?: boolean } = {}): boolean {
    this.leaveFirstPerson();
    // a rover: its whole traverse is the subject, not a view of the planet (also from the surface view, which it leaves)
    if (ids.length === 1 && !opts.points?.length && this.traverseOverlay?.entityId === ids[0] && this.viewCloseUp(ids[0])) return true;
    // surface view of one object: refit inside the surface view instead of leaving it for the globe
    if (this.surfaceOn && ids.length === 1 && !opts.points?.length && this.fitSurface(ids[0])) return true;
    // an entity with a 3D model and nothing else to frame: show the model (following it), not a 3,200 km view of a dot
    if (ids.length === 1 && !opts.points?.length && this.viewModel(ids[0])) return true;
    const pts: number[] = [];
    const v = new THREE.Vector3();
    for (const id of ids) {
      if (this.fitPos(id, v)) pts.push(v.x, v.y, v.z);
    }
    for (const p of opts.points ?? []) {
      this.fixedToWorld(geodeticToFixed({ lat: p.latDeg * DEG, lon: p.lonDeg * DEG, alt: 0 }, EARTH), v);
      pts.push(v.x, v.y, v.z);
    }
    let withPath = false;
    if (opts.includePath !== false && this.selectedId && ids.includes(this.selectedId) && this.pathStatus.active) {
      this.pathOverlay?.worldPoints(this.frameInfo.spin, (x, y, z) => pts.push(x, y, z));
      withPath = true;
    }
    return this.frameSphere(pts, !withPath);
  }

  /** Does the entity have a registered 3D model (drawn when the camera is near)? */
  hasModel(id: string | null | undefined): boolean {
    return !!id && this.models.has(id);
  }

  /**
   * CLOSE-UP: the close view of the selected object. An object with a 3D model: the model (`viewModel`). A lander, rover or
   * aircraft on another body (`viewClass` surface): the camera flies to a few km over the site, 45 degrees over the horizon on the
   * Sun's side, looking down at it (lib/traverse.ts `closeUpDirection`), far enough out to hold its whole traverse when the page
   * has fetched one. False for anything else.
   */
  viewCloseUp(id: string): boolean {
    return this.viewModel(id) || this.viewSurface(id);
  }

  private viewSurface(id: string): boolean {
    const rec = this.recs.get(id);
    if (!rec || viewClass(rec) !== 'surface') return false;
    this.leaveFirstPerson();
    const t = clock.now();
    if (!graph.get(id)) graph.upsert(rec);
    const st = graph.stateIn(id, t, 'EARTH:inertial');
    if (!st) return false;
    if (this.surfaceOn) this.setSurfaceMode(false);
    const c = refDisplay(rec.bodyId, t).r;
    const s = sunDirectionEci(t);
    const dir = closeUpDirection([st.r[0] - c[0], st.r[1] - c[1], st.r[2] - c[2]], [s[0], s[1], s[2]]);
    // everything the traverse reaches from the rover must fit
    let reach = 0;
    const tr = this.traverseOverlay?.entityId === id ? this.traverseOverlay : null;
    if (tr && rec.provider?.type === 'geodetic') {
      const here = new Float64Array(3);
      traverseFixed([[rec.provider.latDeg, rec.provider.lonDeg]], rec.bodyId, here);
      const p = tr.fixedPoints;
      reach = reachFrom(p.fixed, p.count, here);
    }
    this.focus({ id, nonce: 0 });
    // the offset is kept in the site's own east/north/up, which the planet's rotation turns: the camera keeps its side and height
    const local = () => {
      const r = this.recs.get(id);
      return r?.provider?.type === 'geodetic' ? siteBasis(r.bodyId, r.provider.latDeg, r.provider.lonDeg, clock.now()) : null;
    };
    const basis = local();
    const a = basis ? localAngles(dir, basis) : { az: Math.atan2(dir[1], dir[0]), el: Math.asin(Math.max(-1, Math.min(1, dir[2]))) };
    this.rig.flyTo({ dist: closeUpDistance(reach, this.camera.fov, this.camera.aspect, FIT_MARGIN), az: a.az, el: a.el, ...(basis ? { local } : {}) });
    this.cb.onFollowChange?.(true);
    return true;
  }

  /**
   * Fly to the entity's 3D model and follow it: the model's own framing distance (ISS 260 m), seen from behind, beside and
   * above on the sunlit side. False when the entity has no model or no state. Leaves the surface view.
   */
  viewModel(id: string): boolean {
    this.leaveFirstPerson();
    const def = this.models.defOf(id);
    const rec = this.recs.get(id);
    if (!def || !rec) return false;
    const t = clock.now();
    if (!graph.get(id)) graph.upsert(rec);
    const st = graph.stateIn(id, t, 'EARTH:inertial');
    if (!st) return false;
    if (this.surfaceOn) this.setSurfaceMode(false);
    this.focus({ id, nonce: 0 });
    const basis = this.models.basisOf(def, st.r, st.v);
    const s = sunDirectionEci(t);
    const dir = basis ? modelViewDirection(basis, [s[0], s[1], s[2]]) : ([s[0], s[1], s[2]] as V3);
    this.rig.flyTo({ dist: def.fitKm, az: Math.atan2(dir[1], dir[0]), el: Math.asin(Math.max(-1, Math.min(1, dir[2]))) });
    this.cb.onFollowChange?.(true);
    return true;
  }

  /** FIT VISIBLE: everything the query leaves on screen (the selection and its related objects always stay). */
  fitVisible(): boolean {
    this.leaveFirstPerson();
    const pts: number[] = [];
    const v = new THREE.Vector3();
    for (const rec of this.recs.values()) {
      if (this.bodyIds.has(rec.id)) continue; // the bodies are scenery here: the Sun on its shell would make FIT VISIBLE a deep-space view
      if (!isDrawn(classify(rec, this.query, this.ctx))) continue;
      if (this.fitPos(rec.id, v)) pts.push(v.x, v.y, v.z);
    }
    return this.frameSphere(pts);
  }

  /** `mayBeSinglePoint`: when everything coincides (< 0.5 km) frame it like a plain selection instead of zooming to metres. */
  private frameSphere(pts: number[], mayBeSinglePoint = true): boolean {
    if (pts.length < 3) return false;
    if (this.surfaceOn) this.setSurfaceMode(false);
    const { c, r } = boundingSphere(pts);
    const radius = Math.max(r, MIN_FIT_RADIUS_KM);
    this.tmp.set(c[0], c[1], c[2]);
    // a single point (nothing to fit) gets the same view as selecting it, not an absurdly close one
    const view = mayBeSinglePoint && r < 0.5 ? viewFor(this.tmp) : null;
    const dist = view?.dist ?? fitDistanceClamped(radius, this.camera.fov, this.camera.aspect, FIT_MARGIN, MIN_TARGET_DIST_KM);
    const look = view ?? fitAngles(c, radius);
    this.follow = false;
    this.freeTarget.set(c[0], c[1], c[2]);
    this.rig.pan.set(0, 0, 0);
    this.rig.flyTo({ dist, az: look?.az ?? this.rig.az, el: look?.el ?? this.rig.el });
    this.cb.onFollowChange?.(false); // before the lock below: setFollow(false) would otherwise clear it
    // a set that sits on the ground (booster, pad, landing zone) must turn with the Earth, or the Earth slides out from under the view
    this.groundLock = null;
    if (altitudeOf(c) < 150 && r < 200) {
      const g = -gmstRad(clock.now());
      this.groundLock = [c[0] * Math.cos(g) - c[1] * Math.sin(g), c[0] * Math.sin(g) + c[1] * Math.cos(g), c[2]];
    }
    return true;
  }

  /** Current display position of any entity: SGP4 from the propagator buffer, others from the graph. */
  private fitPos(id: string, out: THREE.Vector3): boolean {
    if (this.satIndex.has(id)) return this.pointPos(id, out);
    const rec = this.recs.get(id);
    if (!rec?.provider) return false;
    if (!graph.get(id)) graph.upsert(rec);
    return this.worldPos(id, clock.now(), out);
  }

  private fixedToWorld(f: ArrayLike<number>, out: THREE.Vector3, t = clock.now()): void {
    const g = gmstRad(t);
    out.set(f[0] * Math.cos(g) - f[1] * Math.sin(g), f[0] * Math.sin(g) + f[1] * Math.cos(g), f[2]);
  }

  /** Where a fresh surface view centres: the followed object, the focused pad, else the ground point under the view centre. */
  private pickSurfaceSource(): SurfaceSource | null {
    const id = this.follow ? this.followId ?? (this.focusLatLon ? null : this.selectedId) : null;
    // a followed body (the Earth) is no object to stand on: the ground point under the view centre is used instead
    if (id && !this.bodyIds.has(id) && this.worldPos(id, clock.now(), this.tmp)) return { kind: 'entity', id };
    if (this.follow && this.focusLatLon) return { kind: 'latlon', ...this.focusLatLon };
    const dir = this.camera.getWorldDirection(new THREE.Vector3());
    const k = this.sbody.c;
    const c = this.camera.position;
    const rel = new THREE.Vector3(c.x - k[0], c.y - k[1], c.z - k[2]);
    const b = rel.dot(dir);
    const disc = b * b - (rel.lengthSq() - this.sbody.radiusKm * this.sbody.radiusKm);
    const p = disc > 0 && -b - Math.sqrt(disc) > 0 ? c.clone().addScaledVector(dir, -b - Math.sqrt(disc)) : c.clone();
    return this.latLonOfWorld(p, false);
  }

  /** Geodetic latitude/longitude of a world point as a surface source; `keepAlt` keeps its height, else the source is on the ground. */
  private latLonOfWorld(p: THREE.Vector3, keepAlt: boolean): SurfaceSource | null {
    if (this.surfaceBodyId !== 'EARTH') {
      const a = this.axesAt(this.surfaceBodyId, this.surfT());
      if (!a) return null;
      const geo = worldToGround(this.surfaceBodyId, a, [p.x, p.y, p.z]);
      return { kind: 'latlon', lat: geo.lat, lon: geo.lon, alt: keepAlt ? Math.max(0, geo.alt) : 0 };
    }
    if (p.lengthSq() < 1) return null;
    const g = -gmstRad(clock.now());
    const fx = p.x * Math.cos(g) - p.y * Math.sin(g), fy = p.x * Math.sin(g) + p.y * Math.cos(g);
    const geo = fixedToGeodetic([fx, fy, p.z], EARTH);
    return { kind: 'latlon', lat: geo.lat, lon: geo.lon, alt: keepAlt ? Math.max(0, geo.alt) : 0 };
  }

  /** Pin an entity source to where the object is now, at its current height, so the view stays put over the rotating ground. */
  private freezeSurfaceSource(): void {
    const src = this.surfaceSrc;
    if (src?.kind !== 'entity' || !this.worldPos(src.id, clock.now(), this.tmp)) return;
    const ll = this.latLonOfWorld(this.tmp, true);
    if (ll) this.surfaceSrc = ll;
  }

  /** Height of an entity above the ground of body `bodyId` (default: the surface body) now, km, or null when it has no position. */
  private entityAltKm(id: string, bodyId = this.surfaceBodyId): number | null {
    const sb = this.groundOf(bodyId, this.surfT());
    return sb && this.worldPos(id, clock.now(), this.tmp) ? altitudeOf([this.tmp.x, this.tmp.y, this.tmp.z], sb) : null;
  }

  /** Surface camera distance that frames an object together with the ground below it, or null when it has no position. */
  private surfaceFitDist(id: string): number | null {
    const alt = this.entityAltKm(id);
    return alt === null ? null : surfaceFitDistance(alt, this.camera.fov, this.camera.aspect);
  }

  /** Camera distance on entering the surface view of `src`: the object's fit, or a regional view of a ground point. */
  private surfaceDist(src: SurfaceSource | null): number {
    return (src?.kind === 'entity' ? this.surfaceFitDist(src.id) : null) ?? Math.min(SURFACE_POINT_DIST_KM, this.sbody.radiusKm * 0.1);
  }

  /**
   * End of focus(): decide whether the camera should be in the surface orientation for what was just focused. Entering
   * (or staying) is the default for anything near its primary body (`shouldAutoSurface`: the Earth, the Moon, Mars, ...); a
   * deep-space object takes the camera back to the globe view, and an object of another body moves the view to that body; a user
   * who switched the surface view off keeps the globe view.
   * Internal refocuses (`nonce` 0: FIT in the surface view, MODEL) frame their own view and are left alone.
   */
  private applyAutoSurface(req: FocusRequest): void {
    if (req.nonce === 0) return;
    const id = req.id;
    const rec = id ? this.recs.get(id) ?? null : null;
    // a pad focused by latitude and longitude is on the Earth; the free camera stands on the frame's body
    const bodyId = id ? this.bodyForRec(rec) : req.lat !== undefined ? 'EARTH' : this.bodyForRec(null);
    const alt = id ? (bodyId ? this.entityAltKm(id, bodyId) : null) : 0;
    const want = shouldAutoSurface(rec, alt, { pref: this.surfaceAuto, bodyId });
    if (this.surfaceOn && (!want || bodyId !== this.surfaceBodyId)) {
      // deep space, or an object of another body: leave this view (the next one is entered below)
      this.setSurfaceMode(false);
      const fr = this.followedRec();
      if (!want && this.followFn?.(this.tmp, clock.now())) this.rig.flyTo(fr ? this.viewOf(fr, this.tmp) : viewFor(this.tmp));
    }
    if (!this.surfaceOn) {
      if (want) this.setSurfaceMode(true);
    } else if (want) {
      // another object (or pad) of the same body: same view direction, refit distance for it
      this.rig.flyTo({ dist: this.surfaceDist(this.surfaceSrc), az: this.rig.az, el: this.rig.el });
    }
  }

  /**
   * FIT of one entity while in surface view: stay in the view, follow the entity and refit so the object and the ground below
   * it are on screen. False when the entity has no position (the caller falls back to the globe fit).
   */
  private fitSurface(id: string): boolean {
    const rec = this.recs.get(id);
    if (!rec?.provider) return false;
    if (this.bodyForRec(rec) !== this.surfaceBodyId) return false; // an object of another body: the globe fit takes the view there
    if (!graph.get(id)) graph.upsert(rec);
    const dist = this.surfaceFitDist(id);
    if (dist === null) return false;
    this.focus({ id, nonce: 0 });
    this.cb.onFollowChange?.(true);
    this.rig.flyTo({ dist, az: this.rig.az, el: SURFACE_EL });
    return true;
  }

  /**
   * A pan drag in surface view: slide the target along the ground. A followed object is let go first and the target stays
   * where the object was, at its height, over the rotating ground; the drag then moves it along the sphere at that height.
   */
  private panSurface(eastKm: number, northKm: number, frame: SurfaceFrame): void {
    if (!this.surfaceOn) return;
    if (this.follow) {
      this.setFollow(false);
      this.cb.onFollowChange?.(false);
    }
    this.freezeSurfaceSource();
    const src = this.surfaceSrc;
    if (src?.kind !== 'latlon') return;
    // slide the target over the sphere along the camera frame's own axes: a great-circle move crosses the poles, where
    // stepping latitude/longitude cannot (and where the longitude change per km blows up)
    if (!this.surfaceTarget(this.tmp, this.surfT())) return;
    const move: V3 = [
      frame.e[0] * eastKm + frame.n[0] * northKm,
      frame.e[1] * eastKm + frame.n[1] * northKm,
      frame.e[2] * eastKm + frame.n[2] * northKm,
    ];
    const p = moveOnSphere([this.tmp.x, this.tmp.y, this.tmp.z], move, this.sbody.c);
    const ll = this.latLonOfWorld(this.tmp.set(p[0], p[1], p[2]), false);
    if (ll?.kind === 'latlon') this.surfaceSrc = { kind: 'latlon', lat: ll.lat, lon: ll.lon, alt: src.alt };
  }

  /** World position of the surface camera's target at sim time `t`: the object itself, or a point over the ground. Null when its source has no position. */
  private surfaceTarget(out: THREE.Vector3, t: number): boolean {
    const src = this.surfaceSrc;
    if (!src) return false;
    if (src.kind === 'entity') return this.worldPos(src.id, t, out);
    if (this.surfaceBodyId !== 'EARTH') {
      const a = this.axesAt(this.surfaceBodyId, t);
      if (!a) return false;
      const w = groundPointWorld(this.surfaceBodyId, a, src.lat, src.lon, src.alt ?? 0, this.sbPoint);
      out.set(w[0], w[1], w[2]);
      return true;
    }
    this.fixedToWorld(geodeticToFixed({ lat: src.lat, lon: src.lon, alt: src.alt ?? 0 }, EARTH), out, t);
    return true;
  }

  /** The HUD's `CAM d`: from the frame centre when the HUD names a frame (`FROM <frame>`), else to the camera's target. */
  private hudDistanceKm(): number {
    if (isEarthCentre(this.frameCentre) && !this.frameLocked) return this.rig.dist;
    const c = this.worldPos(this.frameCentre, clock.now(), this.tmp) ? ([this.tmp.x, this.tmp.y, this.tmp.z] as V3) : null;
    const p = this.camera.position;
    return distanceFromCentre([p.x, p.y, p.z], c, this.rig.dist);
  }

  getStats(): SceneStats {
    const plan = this.pathStatus.plan;
    const now = clock.now();
    return {
      fps: this.fps,
      distKm: this.hudDistanceKm(),
      altKm: this.rig.altitudeKm,
      satCount: this.propagator.ids.length,
      dynCount: this.dynIds.length,
      detail: this.detail.stats,
      detailEnabled: this.detail.enabled,
      surface: this.surfaceOn,
      firstPerson: this.fp ? { id: this.fp.id, name: this.recs.get(this.fp.id)?.name ?? this.fp.id, az: this.rig.az, el: this.rig.el, fovDeg: this.camera.fov } : null,
      path: this.pathStatus.active && plan ? { pastMs: plan.t0 - now, futureMs: plan.t1 - now } : null,
      scope: { mode: this.scopeMode, ...this.scopeCounts, focus: this.scopeFocus },
      frame: { label: centreLabel(this.frameCentre, (id) => this.recs.get(id)), isDefault: isEarthCentre(this.frameCentre), locked: this.frameLocked },
      models: this.models.activeIds,
      arrays: this.models.activeIds.some((id) => this.models.defOf(id)?.key === 'iss') ? { sources: this.issSources, joints: this.issJointsNow } : null,
    };
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.earthRetry);
    this.renderer.setAnimationLoop(null);
    this.ro.disconnect();
    this.cleanup.forEach((fn) => fn());
    this.rig.destroy();
    this.propagator.dispose();
    this.minor.dispose();
    this.models.dispose();
    this.celestial.dispose();
    this.detail.dispose();
    this.patch.dispose();
    this.overlays.forEach((o) => o.dispose());
    this.traverseOverlay?.dispose();
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose?.();
      const mat = m.material as THREE.Material | THREE.Material[] | undefined;
      (Array.isArray(mat) ? mat : mat ? [mat] : []).forEach((x) => x.dispose());
    });
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // ------------------------------------------------------------------ construction helpers

  private buildGraticule(): THREE.LineSegments {
    const pts: number[] = [];
    const seg = (lat0: number, lon0: number, lat1: number, lon1: number) => {
      for (const [la, lo] of [[lat0, lon0], [lat1, lon1]]) pts.push(...geodeticToFixed({ lat: la * DEG, lon: lo * DEG, alt: 0.45 }, EARTH));
    };
    for (let lat = -60; lat <= 60; lat += 30) for (let lon = -180; lon < 180; lon += 1) seg(lat, lon, lat, lon + 1);
    for (let lon = -180; lon < 180; lon += 30) for (let lat = -90; lat < 90; lat += 1) seg(lat, lon, lat + 1, lon);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const lines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x9fc6e8, transparent: true, opacity: 0.1, depthWrite: false }));
    lines.renderOrder = 2;
    return lines;
  }

  /**
   * Earth map: the 8192 x 4096 base map the data engine streams from NASA GIBS on the first run and keeps in the browser (Api
   * `bodyTexture('EARTH')`, engine/textures.ts), asked for at startup; the procedural shading stays until it has arrived and when it
   * cannot be had (offline on a first run), and then it is asked for again after `mapRetryDelayMs` (a handful of times, then it
   * waits for a reload). A map wider than the GPU's maximum texture size is scaled down to that size rather than dropped, so a
   * small GPU still gets the best map it can hold. Close views add the streamed DETAIL tiles. The preview is only asked for on the first
   * attempt (a retry is the full map alone), so the retries stay far under the `gibs-basemap` hourly cap.
   */
  private loadEarthTexture(retry = false): void {
    if (this.disposed) return;
    const max = this.renderer.capabilities.maxTextureSize;
    const apply = (tex: THREE.Texture) => {
      tex.colorSpace = THREE.NoColorSpace;
      tex.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
      const old = this.earthMat.uniforms.uTex.value as THREE.Texture | null | undefined;
      if (old) releaseTexture(old);
      this.earthMat.uniforms.uTex.value = tex;
      this.earthMat.uniforms.uHasTex.value = 1;
    };
    const note = (widthPx: number, preview: boolean) => {
      this.earthMap = { widthPx, kmPerTexel: (2 * Math.PI * EARTH.radiusKm) / widthPx, preview };
    };
    const failed = (why: string) => {
      if (this.disposed) return;
      console.info(`[earth] map not available (${why}): procedural Earth`);
      if (++this.earthFailures > 4) return;
      this.earthRetry = setTimeout(() => this.loadEarthTexture(true), mapRetryDelayMs(this.earthFailures));
    };
    // a first run: the 2048 px stand-in fills the wait for the 8192 render (about 20 s); once stored, the engine answers it with null
    let full = false;
    if (!retry) {
      (this.cb.bodyTexture?.('EARTH', true) ?? Promise.resolve(null))
        .then((bytes) => (bytes ? decodeBodyTexture(bytes) : null))
        .then((tex) => {
          if (!tex) return;
          if (this.disposed || full) return releaseTexture(tex);
          console.info('[earth] using the 2048 px preview until the full map has arrived');
          note((tex.image as ImageBitmap).width, true);
          apply(tex);
        }, () => undefined);
    }
    (this.cb.bodyTexture?.('EARTH') ?? Promise.resolve(null))
      .then((bytes) => (bytes ? decodeBodyTexture(bytes) : null))
      .then((tex) => {
        if (this.disposed) return tex ? releaseTexture(tex) : undefined;
        if (!tex) return failed('none yet');
        full = true;
        this.earthFailures = 0;
        const img = tex.image as ImageBitmap;
        if (img.width <= max) {
          console.info(`[earth] using the GIBS base map (${img.width} x ${img.height})`);
          note(img.width, false);
          return apply(tex);
        }
        // too wide for this GPU: scale down to the limit (keeping the aspect ratio) instead of dropping the map
        const canvas = document.createElement('canvas');
        canvas.width = max;
        canvas.height = Math.max(1, Math.round((max * img.height) / img.width));
        canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
        closeImage(tex);
        tex.dispose();
        note(canvas.width, false);
        console.info(`[earth] using the GIBS base map scaled from ${img.width} to ${max} px (GPU texture limit)`);
        const scaled = new THREE.CanvasTexture(canvas);
        scaled.flipY = false; // the canvas holds the bitmap already flipped
        apply(scaled);
      }, (err) => failed(err instanceof Error ? err.message : String(err)));
  }

  /**
   * The Earth base map as drawn: its width in texels after any downscale to the GPU's texture limit, the size of a texel at the equator,
   * and whether it is still the 2048 px first-run preview. Null until a map has arrived (the procedural Earth). The close-up tile layer
   * reads it to decide where its tiles start to beat the base map.
   */
  earthBaseMap(): Readonly<EarthBaseMap> | null {
    return this.earthMap;
  }

  // ------------------------------------------------------------------ point sets

  private onLayout(ids: string[]): void {
    this.satIndex = new Map(ids.map((id, i) => [id, i]));
    this.scene.remove(this.sats.points);
    this.sats.geo.dispose();
    // the sat cloud shares the worker's float64 buffer: it is re-based on the camera every frame
    this.sats = makePointSet(ids.length, this.pointMat, this.propagator.positions);
    this.sats.points.renderOrder = 5;
    this.scene.add(this.sats.points);
    this.applyAppearance();
  }

  private rebuildDyn(): void {
    const ids: string[] = [];
    for (const rec of this.recs.values()) if (!isSgp4(rec) && rec.provider && !this.bodyIds.has(rec.id)) ids.push(rec.id);
    this.dynIds = ids;
    this.dynIndex = new Map(ids.map((id, i) => [id, i]));
    this.scene.remove(this.dyn.points);
    this.dyn.geo.dispose();
    this.dyn = makePointSet(ids.length, this.pointMat);
    this.dyn.points.renderOrder = 5;
    this.scene.add(this.dyn.points);
    this.dynBaseSize = new Float32Array(ids.length);
  }

  /**
   * How the query and HIGHLIGHT draw an entity: not at all (a hide term; left out by an only / text term unless HIGHLIGHT is
   * on), dimmed (HIGHLIGHT: the query or the selection does not pick it), enlarged (HIGHLIGHT: picked) or as usual.
   */
  private lookOf(rec: EntityRecord, c: Class = classify(rec, this.query, this.ctx)): Look {
    if (c === 'hide') return 'hide';
    if (c === 'out') return this.highlight ? 'dim' : 'hide';
    if (this.highlight && (queryActive(this.query) || this.selectedId !== null)) return c === 'show' || this.ctx.focus.has(rec.id) ? 'boost' : 'dim';
    return 'show';
  }

  /** Paint point `i` of a set (colour, glyph, size) for an entity and how the query draws it. 'dim' (HIGHLIGHT) keeps the point but darkens and shrinks it; 'boost' enlarges what HIGHLIGHT picks. */
  private paintPoint(set: PointSet, i: number, rec: EntityRecord | undefined, look: Look): void {
    const key: ColorKey = rec ? colorKeyOf(rec) : 'satellites';
    const c = this.palette.colors[key];
    const k = look === 'dim' ? DIM.colour : 1;
    set.color.setXYZ(i, c.r * k, c.g * k, c.b * k);
    set.glyph.setX(i, rec?.render?.glyph ? GLYPH_ID[rec.render.glyph] : 0);
    // a 3D model drawn for the entity replaces its sprite
    const replaced = !!rec && this.models.spriteHidden.has(rec.id);
    set.size.setX(i, look === 'hide' || replaced ? 0 : POINT_SIZE[key] * (look === 'dim' ? DIM.size : look === 'boost' ? 1.8 : 1));
  }

  /** Appearance of the SGP4 cloud point `i` (entity `id`), with its scope flags. `active`: an only / text term lets its matches through the scope policy. */
  private paintSat(i: number, id: string, active: boolean): void {
    const rec = this.recs.get(id);
    const c = rec ? classify(rec, this.query, this.ctx) : 'hide';
    // the selected point is drawn from the highlight set (updateHighlights), not the cloud
    this.paintPoint(this.sats, i, rec, !rec || id === this.selectedId || id === this.fp?.id ? 'hide' : this.lookOf(rec, c));
    this.satKeep[i] = active && c === 'show' ? 1 : 0;
    this.satExempt[i] = rec && colorKeyOf(rec) === 'launch-vehicles' ? 1 : 0;
  }

  private paintDyn(i: number, id: string, active: boolean): void {
    const rec = this.recs.get(id);
    const c = rec ? classify(rec, this.query, this.ctx) : 'hide';
    this.paintPoint(this.dyn, i, rec, rec && id !== this.fp?.id ? this.lookOf(rec, c) : 'hide'); // the observatory the camera stands at is not drawn
    this.dynBaseSize[i] = this.dyn.size.getX(i);
    this.dynKeep[i] = active && c === 'show' ? 1 : 0;
    this.dynExempt[i] = rec && colorKeyOf(rec) === 'launch-vehicles' ? 1 : 0;
  }

  private pointsPainted(sats: boolean, dyn: boolean): void {
    if (sats) this.sats.color.needsUpdate = this.sats.size.needsUpdate = this.sats.glyph.needsUpdate = true;
    if (dyn) this.dyn.color.needsUpdate = this.dyn.size.needsUpdate = this.dyn.glyph.needsUpdate = true;
    this.scopeDirty = true;
    this.labelsDirty = true;
    this.labelFeatured = null;
  }

  /** Colours, sizes and glyphs of every point, from entity metadata, the query, HIGHLIGHT and the selection. */
  private applyAppearance(): void {
    // with an only / text term, the objects it lets through ('show') are exempt from the scope policy
    const active = queryActive(this.query);
    this.satKeep = new Uint8Array(this.propagator.ids.length);
    this.satExempt = new Uint8Array(this.propagator.ids.length);
    const sats = this.propagator.ids;
    for (let i = 0; i < sats.length; i++) this.paintSat(i, sats[i], active);
    this.dynKeep = new Uint8Array(this.dynIds.length);
    this.dynExempt = new Uint8Array(this.dynIds.length);
    for (let i = 0; i < this.dynIds.length; i++) this.paintDyn(i, this.dynIds[i], active);
    this.pointsPainted(true, true);
  }

  /** The appearance of the points of just these records (a delta that leaves the point sets as they are). */
  private repaint(changed: readonly EntityRecord[]): void {
    const active = queryActive(this.query);
    let sats = false, dyn = false;
    for (const rec of changed) {
      const si = this.satIndex.get(rec.id);
      if (si !== undefined && this.propagator.ids[si] === rec.id && si < this.satKeep.length) {
        this.paintSat(si, rec.id, active);
        sats = true;
        continue;
      }
      const di = this.dynIndex.get(rec.id);
      if (di !== undefined && this.dynIds[di] === rec.id) {
        this.paintDyn(di, rec.id, active);
        dyn = true;
      }
    }
    if (sats || dyn) this.pointsPainted(sats, dyn);
  }

  private updatePadAppearance(): void {
    const sel = this.selectedId;
    const now = clock.now();
    this.launches.forEach((l, i) => {
      const isSel = l.entityId === sel;
      const soon = Date.parse(l.net) - now < 24 * 3600_000 && Date.parse(l.net) - now > -3600_000;
      const c = isSel ? this.palette.colors['launch-vehicles'] : soon ? this.palette.accent : this.palette.colors.ground;
      this.pads.color.setXYZ(i, c.r, c.g, c.b);
      this.pads.size.setX(i, isSel ? 24 : soon ? 17 : 12);
    });
    this.pads.color.needsUpdate = this.pads.size.needsUpdate = true;
  }

  private onClosedOrbit(rec: EntityRecord): boolean {
    graph.upsert(rec);
    const t = clock.now();
    const s = graph.stateIn(rec.id, t, 'EARTH:inertial');
    return !!s && orbitPeriodSec(graph, rec, s, t) !== null;
  }

  /**
   * THE orbit lines (lib/orbit-lines.ts): the selected entity's trajectory and the dimmed orbits of its children, nothing else.
   * They depend on the selection, the catalog and what the query shows, never on the frame or the camera, so this runs when
   * one of those changes and not per frame. A child object that the data does not flag with `render.orbitLine` is a candidate
   * only while it is on a closed orbit (a probe far out is not, and must not take a place of the cap).
   */
  private refreshOrbitLines(): void {
    const want = new Map<string, OrbitRole>();
    const wanted = (rec: EntityRecord) => this.lookOf(rec) !== 'hide' && (!!rec.render?.orbitLine || isBodyEntity(rec) || this.onClosedOrbit(rec));
    for (const l of orbitLines(this.recs, this.selectedId, wanted)) {
      want.set(l.id, l.role);
      graph.upsert(this.recs.get(l.id)!); // an SGP4 entity is in the main-thread graph only while it has an overlay
    }
    const sel = this.selectedId ? this.recs.get(this.selectedId) : undefined;
    for (const [id, o] of this.overlays) {
      if (!want.has(id)) {
        o.dispose();
        this.overlays.delete(id);
      }
    }
    for (const id of want.keys()) {
      if (this.overlays.has(id)) continue;
      const rec = this.recs.get(id)!;
      this.overlays.set(id, new EntityOverlay(this.scene, this.palette.colors[colorKeyOf(rec)]));
    }
    this.overlayRoles = want;

    // trajectory path for a selected entity that has no SGP4 orbit of its own
    const pathId = sel && !isSgp4(sel) && sel.provider && !isSurfaceFixed(sel) && !this.bodyIds.has(sel.id) ? sel.id : null;
    if (pathId !== this.pathOverlayId) {
      this.pathOverlay?.dispose();
      this.pathOverlay = null;
      this.pathOverlayId = pathId;
      this.setPathHover(null);
      this.pathStatus = { active: false, frame: 'inertial', plan: null };
      if (sel && pathId) this.pathOverlay = new PathOverlay(this.scene, this.pointMat, this.palette.colors[colorKeyOf(sel)]);
    }
    this.syncTraverse();
  }

  /** The page fetched (or lost) a rover's traverse: draw it when that rover is selected. */
  setTraverse(entityId: string, traverse: RoverTraverse | null): void {
    const first = !!traverse && !this.traverses.has(entityId);
    if (traverse) this.traverses.set(entityId, traverse);
    else this.traverses.delete(entityId);
    this.syncTraverse();
    // the first answer for the selected rover arrives after the selection's own fit: while the camera is in the Close-up (or the
    // selection is a moment old) refit once to hold the traverse
    if (first && entityId === this.selectedId && this.traverseOverlay && (this.rig.offsetFrame || performance.now() - this.selectedAtWall < 8000)) this.viewSurface(entityId);
  }

  /** The traverse line exists exactly while its rover is selected and its points are known (a surface-fixed object has no other path). */
  private syncTraverse(): void {
    const id = this.selectedId;
    const data = id ? this.traverses.get(id) : undefined;
    const rec = id ? this.recs.get(id) : undefined;
    const want = data && rec && data.points.length >= 2 ? data : null;
    const have = this.traverseOverlay;
    if (have && want && have.entityId === want.entityId && have.points === want.points) return;
    have?.dispose();
    this.traverseOverlay = want && rec ? new TraverseOverlay(this.scene, this.palette.colors[colorKeyOf(rec)], want.entityId, rec.bodyId, want.points) : null;
  }

  // ------------------------------------------------------------------ geometry queries

  /**
   * World (ECI) position of an entity at sim time `t`, float64. A body entity is where its mesh is (`refDisplay`), so
   * focus, follow, frame and orbit lines agree.
   */
  private worldPos(id: string, t: number, out: THREE.Vector3): boolean {
    const rec = this.recs.get(id);
    const body = rec && bodyOf(rec);
    if (body !== undefined) {
      const d = refDisplay(body, t);
      out.set(d.r[0], d.r[1], d.r[2]);
      return true;
    }
    const s = graph.stateIn(id, t, 'EARTH:inertial');
    if (!s) return false;
    // a few-metre nudge for ground contact (shared with the path overlay)
    const r = liftNearSurface(s.r);
    out.set(r[0], r[1], r[2]);
    return true;
  }

  /** Last computed world position of any point (for the hover marker and FIT). */
  private pointPos(id: string, out: THREE.Vector3): boolean {
    const si = this.satIndex.get(id);
    if (si !== undefined) {
      const w = this.sats.pos.world;
      if (w[si * 3] === 0 && w[si * 3 + 1] === 0 && w[si * 3 + 2] === 0) return false;
      out.set(w[si * 3], w[si * 3 + 1], w[si * 3 + 2]);
      return true;
    }
    if (this.bodyIds.has(id)) return this.worldPos(id, clock.now(), out); // a drawn body (hover ring)
    const di = this.dynIndex.get(id);
    if (di === undefined || this.dyn.size.getX(di) === 0) return false;
    const w = this.dyn.pos.world;
    out.set(w[di * 3], w[di * 3 + 1], w[di * 3 + 2]);
    return true;
  }

  /** Earth between the camera and the camera-relative point `rel`? */
  private occludedRel(x: number, y: number, z: number): boolean {
    return this.occ(x, y, z);
  }

  /**
   * Every visible object near a screen point, highest in the hierarchy first, then newest (lib/pick.ts does the scan).
   * Points hidden behind a drawn body (the Earth, Moon, Sun, Mars: `occ`), filtered out or out of scope are skipped, and so are
   * the non-exempt ones over a small, far body's disc (`discCones`, the point shader's own test): the click then finds the
   * body. A plain click uses the first entry, so it agrees with the popup's list; hover takes the nearest object (`nearestFirst`).
   */
  private pickMetaCache: ReturnType<typeof pickMeta> | null = null; // rank and creation time by id, rebuilt after a catalog change
  private pickAll(
    px: number, py: number, max: number, wantTotal = false, nearestFirst = false,
  ): { ids: string[]; total: number } {
    const meta = (this.pickMetaCache ??= pickMeta(this.recs.values()));
    const w = this.container.clientWidth, h = this.container.clientHeight;
    const m = new THREE.Matrix4().multiplyMatrices(this.rcam.projectionMatrix, this.rcam.matrixWorldInverse).elements;
    const source = (set: PointSet, ids: readonly string[], bias: number): PickSource => ({
      ids, rel: set.pos.attr.array as Float32Array, world: set.pos.world, size: set.size.array as Float32Array, show: set.show.array as Float32Array, bias,
    });
    const extras: PickExtra[] = [];
    // a drawn 3D model is pickable as a whole (its sprite is hidden)
    const model = this.models.pick(px, py, m, w, h, PICK_RADIUS_PX);
    if (model) extras.push({ id: model, d2: 0 });
    // the selected entity is drawn from the highlight set, not the sat cloud
    if (this.selectedId && this.hi.size.getX(1) > 0) {
      const a = this.hi.pos.attr;
      const p = new THREE.Vector3(a.getX(1), a.getY(1), a.getZ(1));
      const rel: [number, number, number] = [p.x, p.y, p.z];
      p.project(this.rcam);
      const dx = (p.x * 0.5 + 0.5) * w - px, dy = (1 - (p.y * 0.5 + 0.5)) * h - py;
      if (p.z < 1 && dx * dx + dy * dy <= PICK_RADIUS_PX * PICK_RADIUS_PX) extras.push({ id: this.selectedId, d2: dx * dx + dy * dy, rel });
    }
    // the drawn bodies (Earth, Moon, Sun, Mars) are listed only where no object is (lib/pick.ts `resolvePick`): the Earth's
    // disc must not turn a click on a satellite drawn over it into a choice popup when zoomed in
    // one precedence rule between bodies and objects (lib/pick.ts `pickPrecedence`): the cursor in a body's disc belongs to it; a
    // moon's or an object's wider hit area does not reach into a planet's disc
    const scan = bodyPickScan(this.celestial.shownBodies(), { origin: this.frameInfo.originV3, m, w, h, px, py, fovDeg: this.lensFov });
    const bodies = () => scan.extras;
    const cones = this.discCones;
    const r = gatherWithBodies(
      [source(this.sats, this.propagator.ids, 0), source(this.dyn, this.dynIds, 60)], extras, bodies, m, w, h, px, py,
      {
        max, wantTotal, nearestFirst, ranks: meta.ranks, created: meta.created, occluded: (x, y, z) => this.occludedRel(x, y, z),
        covers: scan.covers, discHidden: (x, y, z) => hiddenByDisc(x, y, z, cones),
      },
    );
    return { ids: r.items.map((i) => i.id), total: r.total };
  }

  /** Pick the minor planet cloud at a screen point (CSS px in the container); true when a point was hit (the orbit arrives asynchronously). */
  private pickMinorPlanet(px: number, py: number): boolean {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    const v = new THREE.Vector3((px / w) * 2 - 1, 1 - (py / h) * 2, 0.5).unproject(this.rcam).normalize();
    const pxPerRad = h / (2 * Math.tan((this.lensFov * DEG) / 2));
    // the same two tests the point shader applies: a drawn body in front, a small far body's disc over it
    const cones = this.discCones;
    return this.minor.pick([v.x, v.y, v.z], PICK_RADIUS_PX / pxPerRad, (x, y, z) => this.occludedRel(x, y, z) || hiddenByDisc(x, y, z, cones), (o) => { if (o) this.cb.onPickMinorPlanet?.(o); });
  }

  /** View menu "Minor planets": draw the cloud or not (it is fetched the first time it is on). */
  setMinorPlanets(on: boolean, getApi?: () => Api): void {
    this.minor.setEnabled(on);
    if (on && getApi) this.minor.load(getApi);
  }

  /** The engine's minor-planet download state: a finished download makes the layer read the index now. */
  setMinorPlanetState(state: 'none' | 'downloading' | 'ready' | 'failed'): void {
    this.minor.notify(state);
  }

  /** What hover lands on: the nearest visible object, or the body whose disc the hidden objects are over. */
  private pick(px: number, py: number): string | null {
    return this.pickAll(px, py, 1, false, true).ids[0] ?? null;
  }

  /**
   * The choice popup's highlight (null: popup closed). The object gets the hover ring, the mouse hover is suspended while
   * a highlight is set (the popup is a sibling of the canvas, so the pointer leaving the canvas must not clear it).
   */
  setPreview(id: string | null): void {
    if (id === this.previewId) return;
    this.previewId = id;
    this.hoverId = id;
    this.scopeDirty = true; // the hovered object is exempt from scope thinning
    this.renderer.domElement.style.cursor = '';
    this.cb.onHover(null);
  }

  // ------------------------------------------------------------------ interaction

  private attachPointerHandlers(dom: HTMLElement): void {
    const rel = (e: PointerEvent) => {
      const r = dom.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const onMove = (e: PointerEvent) => {
      this.mouse = e.buttons ? null : rel(e);
      if (e.buttons) {
        this.setHover(null);
        this.setPathHover(null);
      }
    };
    const onDown = (e: PointerEvent) => {
      this.down = { ...rel(e), t: performance.now() };
    };
    const onUp = (e: PointerEvent) => {
      const d = this.down;
      this.down = null;
      if (!d || e.button !== 0) return;
      const p = rel(e);
      if (Math.hypot(p.x - d.x, p.y - d.y) > 4 || performance.now() - d.t > 600) return;
      // one candidate selects it (a body too: objects over a small far body are hidden, so that click lands on the body); several open the choice popup
      const { ids, total } = this.pickAll(p.x, p.y, POPUP_MAX, true);
      // first-person: the ground under the cursor is the Earth, and a click on it must not end the view (only an object or empty sky is picked)
      if (this.fp && ids.length > 0 && ids.every((id) => this.bodyIds.has(id))) return;
      // the trajectory is the lowest priority: below every object and the popup. Over a body alone (zoomed in, the Earth's
      // disc covers the view) it still wins, or a path over the globe could not be clicked
      if (ids.every((id) => this.bodyIds.has(id))) {
        const hit = this.pathHitAt(p.x, p.y);
        if (hit && this.cb.onPathSeek) {
          this.setHover(null);
          this.setPathHover(null);
          this.cb.onPathSeek({ id: hit.id, tMs: hit.tMs });
          return;
        }
      }
      // nothing else under the cursor: the nearest drawn point of the minor planet cloud, if any (its orbit comes back from the worker)
      if (ids.length === 0 && this.cb.onPickMinorPlanet && this.pickMinorPlanet(p.x, p.y)) return;
      if (ids.length === 1 || (ids.length > 1 && !this.cb.onPickMany)) this.cb.onPick(ids[0]);
      else if (ids.length > 1) {
        this.setHover(null);
        this.cb.onPickMany?.(ids, total, p.x, p.y);
      }
    };
    const onLeave = () => {
      this.mouse = null;
      this.setHover(null);
      this.setPathHover(null);
    };
    dom.addEventListener('pointermove', onMove);
    dom.addEventListener('pointerdown', onDown);
    dom.addEventListener('pointerup', onUp);
    dom.addEventListener('pointerleave', onLeave);
    this.cleanup.push(() => {
      dom.removeEventListener('pointermove', onMove);
      dom.removeEventListener('pointerdown', onDown);
      dom.removeEventListener('pointerup', onUp);
      dom.removeEventListener('pointerleave', onLeave);
    });
  }

  /**
   * The selected launch path under a screen point, or null: nearest point of the drawn polyline within PATH_HIT_PX
   * (lib/path-pick.ts, in screen space, so it is right in any frame and view), not hidden behind a body.
   */
  private pathHitAt(px: number, py: number): (PathHit & { id: string }) | null {
    const po = this.pathOverlay, id = this.pathOverlayId;
    if (!po || !id || !this.pathStatus.active || !this.cb.onPathSeek) return null;
    const s = po.pickSamples();
    if (!s) return null;
    const m = new THREE.Matrix4().multiplyMatrices(this.rcam.projectionMatrix, this.rcam.matrixWorldInverse).elements;
    const hit = nearestOnPath({
      rel: s.rel, times: s.times, count: s.count, m, w: this.container.clientWidth, h: this.container.clientHeight, px, py,
      occluded: (x, y, z) => this.occludedRel(x, y, z),
    });
    return hit && { ...hit, id };
  }

  /** Hover state of the trajectory: highlight, pointer cursor and the callback (tooltip); called with null to clear. */
  private setPathHover(hit: (PathHit & { id: string }) | null, x = 0, y = 0): void {
    const was = this.pathHover;
    this.pathHover = hit;
    this.pathOverlay?.setHighlight(!!hit);
    if (hit || was) this.renderer.domElement.style.cursor = hit || this.hoverId ? 'pointer' : '';
    if (hit) this.cb.onPathHover?.({ id: hit.id, tMs: hit.tMs, x, y, sx: hit.sx, sy: hit.sy });
    else if (was) this.cb.onPathHover?.(null);
  }

  private setHover(id: string | null, x = 0, y = 0): void {
    if (this.previewId) return; // the popup's highlight owns the hover ring
    this.hoverId = id;
    this.renderer.domElement.style.cursor = id ? 'pointer' : '';
    this.cb.onHover(id ? { id, x, y } : null);
  }

  /**
   * Container size changed (ResizeObserver, which runs after layout and before paint). `setSize` reallocates the drawing
   * buffer and so CLEARS it: if the next draw waited for the animation loop the browser would composite one blank
   * canvas per resize step (a flash on every step of a splitter drag). So the buffer is refilled synchronously here,
   * with the new aspect ratio, before the browser can paint. The canvas CSS size stays 100% of the container
   * (`updateStyle: false`), so until the buffer is refilled the browser at worst stretches the old one instead of
   * showing a mis-sized or empty canvas.
   */
  private resize(): void {
    const w = Math.max(1, this.container.clientWidth), h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h, false);
    if (!this.stageGoal) this.stage = { x: 0, y: 0, w, h };
    this.applyStage();
    if (!this.disposed && this.started && !this.paused) this.draw(performance.now());
  }

  // ------------------------------------------------------------------ the stage

  /**
   * The part of the canvas that is not covered by panels, in CSS px of the container (null: all of it). The canvas fills the window
   * and the panels lie over it, so the camera is composed for the stage: what it is centred on is in the middle of the stage, and FIT
   * and the default view fill the stage, not the window. A change glides (at once with reduced motion, and for the first one).
   */
  setStage(rect: StageRect | null): void {
    const first = !this.stageGoal;
    this.stageGoal = rect ? { ...rect } : null;
    if (first || prefersReducedMotion()) {
      this.stage = this.stageTarget();
      this.applyStage();
    }
  }

  /** The first-person view (and the Sky view over it) uses the whole canvas: the sky survey behind it is centred on the window. */
  private stageTarget(): StageRect {
    const w = Math.max(1, this.container.clientWidth), h = Math.max(1, this.container.clientHeight);
    const g = this.stageGoal;
    return !g || this.fp || g.w < 40 || g.h < 40 ? { x: 0, y: 0, w, h } : { ...g };
  }

  /** One step of the glide to the stage asked for. */
  private easeStage(wall: number): void {
    const dt = Math.min(0.1, Math.max(0, (wall - this.stageAt) / 1000));
    this.stageAt = wall;
    const to = this.stageTarget(), s = this.stage;
    if (s.x === to.x && s.y === to.y && s.w === to.w && s.h === to.h) return;
    const k = prefersReducedMotion() ? 1 : 1 - Math.exp(-dt / STAGE_TAU_S);
    let far = 0;
    for (const p of ['x', 'y', 'w', 'h'] as const) {
      s[p] += (to[p] - s[p]) * k;
      far = Math.max(far, Math.abs(to[p] - s[p]));
    }
    if (far < 0.25) this.stage = to;
    this.applyStage();
  }

  private applyStage(): void {
    this.camera.aspect = this.stage.w / this.stage.h;
    this.camera.updateProjectionMatrix();
  }

  /** Vertical field (deg) of the whole canvas: wider than `camera.fov`, which is the field of the stage. Everything that turns angles into canvas pixels uses this one. */
  private get lensFov(): number {
    const h = Math.max(1, this.container.clientHeight);
    return (2 * Math.atan(Math.tan((this.camera.fov * DEG) / 2) * (h / this.stage.h))) / DEG;
  }

  private get lensAspect(): number {
    return Math.max(1, this.container.clientWidth) / Math.max(1, this.container.clientHeight);
  }

  /** The aspect for culling cones round the look direction: widened by how far that direction is from the middle of the canvas, so nothing at the far edge is dropped. */
  private cullAspect(): number {
    const w = Math.max(1, this.container.clientWidth), h = Math.max(1, this.container.clientHeight), s = this.stage;
    const dx = Math.abs(s.x + s.w / 2 - w / 2), dy = Math.abs(s.y + s.h / 2 - h / 2);
    return (w + 2 * dx + 2 * dy) / h;
  }

  /** The opening move (ui/Boot.tsx): the Earth turns into the default view. Not when a remembered frame or a selection already moved the camera. */
  intro(): void {
    if (this.selectedId || this.follow || this.fp || this.surfaceOn || prefersReducedMotion()) return;
    const { dist, az, el } = this.rig;
    this.rig.az = az - 1.5;
    this.rig.el = el - 0.2;
    this.rig.flyTo({ dist, az, el, durationMs: INTRO_MS });
  }

  /** Radius of the Earth's disc on the canvas, CSS px, and its centre: where the opening ring lands. Null when the camera is not looking at the Earth from afar. */
  earthDisc(): { x: number; y: number; r: number } | null {
    const d = this.camera.position.length();
    if (this.fp || d < RE * 1.5 || this.rig.target.lengthSq() > RE * RE) return null;
    const px = this.stage.h / (2 * Math.tan((this.camera.fov * DEG) / 2));
    return { x: this.stage.x + this.stage.w / 2, y: this.stage.y + this.stage.h / 2, r: Math.tan(Math.asin(RE / d)) * px };
  }

  /**
   * The opening's small Earth (ui/Boot.tsx): the finished picture is scaled as a whole, so that the disc lands at `at` (window px).
   * The camera, the stage and everything composed for them stay as they are, so letting go is exact.
   */
  placeEarth(at: { x: number; y: number; r: number } | null): void {
    const el = this.renderer.domElement, disc = at && this.earthDisc();
    if (!at || !disc) {
      el.style.transform = el.style.transformOrigin = '';
      return;
    }
    const box = this.container.getBoundingClientRect(), k = at.r / disc.r;
    el.style.transformOrigin = '0 0';
    el.style.transform = `translate(${at.x - box.left - disc.x * k}px, ${at.y - box.top - disc.y * k}px) scale(${k})`;
  }

  // ------------------------------------------------------------------ frame loop

  private frame(): void {
    if (this.disposed) return;
    const wall = performance.now();
    this.fps += ((1000 / Math.max(1, wall - this.lastFrame)) - this.fps) * 0.05;
    if (perf.on && this.lastFrame) perf.time('frame', wall - this.lastFrame);
    this.lastFrame = wall;
    this.draw(wall);
    if (perf.on) {
      perf.time('draw', performance.now() - wall);
      perf.frameDone();
    }
  }

  /** Advance everything to the current sim time and render one frame. */
  private draw(wall: number): void {
    // ONE sim time for the whole frame: markers, followed anchor, overlays and the camera must all be evaluated at the
    // same instant, or at x600 a few milliseconds of skew between them is a visible wobble of the followed object
    const t = clock.now();
    this.easeStage(wall);

    const gmst = gmstRad(t);
    this.earthGroup.rotation.z = gmst;
    const s = sunDirectionEci(t);
    this.sun.set(s[0], s[1], s[2]);

    // the worker samples the satellites at ~30 Hz: carry them to this frame's time, as the followed anchor is
    this.propagator.dirty = false;
    this.propagator.advance(t);
    this.updateDyn(t);
    this.updateHighlights(t);
    this.updateOverlays(t, wall);

    // camera
    this.frameT = t;
    let anchored: boolean;
    let focusBody: string | undefined;
    // first-person: the camera stands at the observatory, which must have a position (else the view ends, like the surface view)
    if (this.fp && !this.worldPos(this.fp.id, t, this.anchor)) {
      // the observatory lost its position (an ephemeris window ended): a free globe view where we stood, and Follow is off to match
      this.leaveFirstPerson();
      this.setFollow(false);
      this.cb.onFollowChange?.(false);
    }
    if (this.fp) {
      anchored = true;
    } else if (this.surfaceOn) {
      this.refreshSurfaceBody(this.surfaceBodyId, t); // the body moves and turns: its centre and pole as of now
      anchored = this.surfaceTarget(this.anchor, t);
      if (!anchored) this.setSurfaceMode(false); // the anchored object lost its position: back to the globe
      // an object may be approached as in the globe view (the camera itself still stops the body's altitude floor above the ground)
      const src = this.surfaceSrc;
      this.rig.minDist = src?.kind === 'entity' ? this.models.defOf(src.id)?.minViewKm ?? MIN_TARGET_DIST_KM : this.sbody.floorKm;
    } else {
      if (this.untrackedId && this.untrackedId === this.selectedId && this.follow && this.worldPos(this.untrackedId, t, this.tmp)) {
        // the untracked entity gained a position (the clock reached its data): follow it for real
        const r = this.recs.get(this.untrackedId);
        this.untrackedId = null;
        if (r) this.focusEntity(r);
      }
      anchored = this.follow && this.followFn ? this.followFn(this.anchor, t) : false;
      if (!anchored && this.groundLock) this.fixedToWorld(this.groundLock, this.freeTarget, t);
      // orbiting the Earth's centre: stop MIN_ALT_KM above the ground; orbiting an object: nearly touching it is fine
      const modelMin = anchored ? this.models.defOf(this.followId)?.minViewKm : undefined;
      focusBody = anchored ? this.followedBody() : undefined;
      const bodyMin = focusBody ? refMinDistKm(focusBody) : undefined;
      this.rig.minDist = anchored || this.freeTarget.lengthSq() > 1 ? bodyMin ?? modelMin ?? MIN_TARGET_DIST_KM : RE + MIN_ALT_KM;
    }
    // the blend out of a surface view goes round a body that keeps moving (Mars 40 to 60 km in 1.5 s): its centre stays current
    if (!this.surfaceOn && !this.fp && this.rig.blending && this.surfaceBodyId !== 'EARTH') this.refreshSurfaceBody(this.surfaceBodyId, t);
    this.rig.update(anchored ? this.anchor : null, this.freeTarget, wall);
    this.updateDetail(wall);

    this.prepareRender(gmst, t);
    this.updateModels(t);
    const tScope = perf.on ? performance.now() : 0;
    const scanned = this.refreshScope(wall);
    if (perf.on && scanned) perf.time('scope', performance.now() - tScope);

    if (this.mouse && wall - this.lastPickAt > 40 && !this.rig.flying) {
      this.lastPickAt = wall;
      const id = this.pick(this.mouse.x, this.mouse.y);
      // the trajectory under the cursor wins over a body (the Earth's disc covers the view) but never over an object
      const onPath = !this.previewId && (!id || this.bodyIds.has(id)) ? this.pathHitAt(this.mouse.x, this.mouse.y) : null;
      if (onPath) {
        if (this.hoverId) this.setHover(null);
      } else if (id || this.hoverId) this.setHover(id, this.mouse.x, this.mouse.y);
      this.setPathHover(onPath, this.mouse.x, this.mouse.y);
    }

    this.renderer.render(this.scene, this.rcam);
    this.updatePathLabels();
    this.updateLabels(wall);
  }

  /**
   * Floating origin: everything the GPU sees is camera-relative. Positions are subtracted in float64 here; the render
   * camera sits at the origin with the logical camera's orientation; the Earth and atmosphere objects are moved to minus
   * the camera position (their own vertices are static and only a few hundred metres of float32 noise at the surface).
   */
  private prepareRender(gmst: number, t: number): void {
    const cam = this.camera;
    const f = this.frameInfo;
    f.set(cam.position, gmst);

    const rc = this.rcam;
    rc.fov = cam.fov;
    rc.near = NEAR_KM;
    rc.far = FAR_KM;
    // the lens is that of the stage; the canvas shows more of the same picture around it (an off-axis frustum). This also updates the matrices
    const st = this.stage;
    rc.setViewOffset(st.w, st.h, -st.x, -st.y, Math.max(1, this.container.clientWidth), Math.max(1, this.container.clientHeight));
    rc.position.set(0, 0, 0);
    rc.quaternion.copy(cam.quaternion);
    rc.updateMatrixWorld(true);

    this.earthGroup.position.copy(f.origin).negate();
    this.atmo.position.copy(f.origin).negate();
    this.celestial.update(t, f.origin);

    // every drawn body hides what is behind it: ONE list (`celestial.bodies()`) gives the occluder slots, which feed the point
    // shader's uniforms and the CPU test (`this.occ`) alike, and the disc cones below (uniform updates, no buffer upload)
    const u = this.pointMat.uniforms;
    const bodies = this.celestial.bodies();
    this.occluders.build(bodies, this.lensFov, this.container.clientHeight);
    setOccluderUniforms(u, this.occluders);
    // small, far bodies hide the non-exempt points over their disc: one cone per drawn body
    this.discCones = discGroups(bodies, this.lensFov, this.container.clientHeight, undefined, undefined, this.coneStats);
    this.discCones.forEach((g, i) => {
      u.uGroup.value[i].set(g.x, g.y, g.z, g.sinR);
      u.uGroupD.value[i] = g.dist;
      u.uGroupE.value[i].set(g.shell, g.back);
    });

    // the minor planet cloud: hidden when `classify()` hides (or the query leaves out) a representative minor planet record or the scope drops it (no rule of its own);
    // per-cell offsets in float64 (anchor + Sun - camera), culling and detail, a new worker pass when its positions are visibly old
    this.minor.setHidden(!isDrawn(classify(MINOR_PLANET_PROBE, this.query, this.ctx)) || !inScope({ parent: 'SUN', keep: false, kind: 'asteroid' }, this.scopeBodySet, this.scopeMode));
    const dirV = cam.getWorldDirection(this.patchDir);
    this.minor.update({
      origin: f.origin, dir: [dirV.x, dirV.y, dirV.z], sun: sunPositionEci(t), simMs: t, fovRad: this.lensFov * DEG, aspect: this.cullAspect(), heightPx: this.container.clientHeight,
    });

    this.celestial.applyScope(this.bodyScoped, this.lensFov, this.container.clientHeight); // another planet's moons: no glyph, label or pick
    this.celestial.updateMarkers(this.lensFov, this.container.clientHeight); // glyphs of the bodies too small to see
    this.celestial.updateMeshes(this.lensFov, this.container.clientHeight, selectedBodyEntityId(this.selectedId ? this.recs.get(this.selectedId) : null)); // body maps and models: when approached, or when the selection is the body or sits on it
    const tUp = perf.on ? performance.now() : 0;
    this.sats.pos.upload(f);
    this.dyn.pos.upload(f);
    this.pads.pos.upload(f);
    this.hi.pos.upload(f);
    this.overlays.forEach((o) => o.uploadFrame(f));
    this.pathOverlay?.uploadFrame(f);
    this.traverseOverlay?.uploadFrame(f);
    this.patch.update(t, f.origin, cam.getWorldDirection(this.patchDir), this.lensFov, this.cullAspect(), this.container.clientHeight);
    if (perf.on) perf.time('upload', performance.now() - tUp);
  }

  private makeModelFrame(): ModelFrame {
    const rec = (id: string) => this.recs.get(id);
    return {
      t: 0,
      camera: this.camera.position,
      fovRad: 0,
      viewportPx: 1,
      sunDir: [1, 0, 0],
      approx: (id, out) => {
        const si = this.satIndex.get(id);
        const di = this.dynIndex.get(id);
        const set = si !== undefined ? this.sats : di !== undefined ? this.dyn : null;
        const i = si ?? di;
        if (!set || i === undefined) return false;
        const w = set.pos.world;
        if (w[i * 3] === 0 && w[i * 3 + 1] === 0 && w[i * 3 + 2] === 0) return false;
        out.set(w[i * 3], w[i * 3 + 1], w[i * 3 + 2]);
        return true;
      },
      resolve: (id, t) => {
        const s = graph.stateIn(id, t, 'EARTH:inertial');
        if (!s) return null;
        return { r: liftNearSurface(s.r), v: s.v };
      },
      visibility: (id) => {
        if (id === this.fp?.id) return 'hide'; // the model of the observatory the camera stands at would surround the camera
        const r = rec(id);
        const look = r ? this.lookOf(r) : 'hide';
        return look === 'boost' ? 'show' : look;
      },
      inScope: (id) => {
        if (this.scopeMode === 'all' || this.ctx.focus.has(id)) return true;
        const si = this.satIndex.get(id);
        if (si !== undefined) return this.sats.show.getX(si) > 0.5;
        const di = this.dynIndex.get(id);
        return di !== undefined && this.dyn.show.getX(di) > 0.5;
      },
      spritePx: (id) => {
        const r = rec(id);
        return r ? POINT_SIZE[colorKeyOf(r)] : 8;
      },
      attitude: (id) => (this.issSources.attitude && isIss(rec(id)) ? this.issTracker.arrays?.attitude : undefined),
      joints: (id, def, _t, sunBody) => {
        if (def.key !== 'iss' || !isIss(rec(id))) return undefined;
        const joints = issJoints({ sunBody, sarjLive: this.issTracker.sarj(Date.now()), sources: this.issSources });
        this.issJointsNow = joints;
        return joints;
      },
    };
  }

  /** Models near the camera: place camera-relative, pose from the state, and swap sprites out where the model takes over. */
  private updateModels(t: number): void {
    if (!this.models.size) return;
    const f = this.modelFrame;
    f.t = t;
    f.fovRad = (this.lensFov * Math.PI) / 180;
    f.viewportPx = Math.max(1, this.container.clientHeight);
    const s = sunDirectionEci(t);
    f.sunDir = [s[0], s[1], s[2]];
    // a model is only drawn with a state, so the computed fallback is always available here
    this.issSources = arraySources(this.issTracker.arrays, { liveClock: clock.snapshot().mode === 'live', nowMs: Date.now(), haveState: true });
    if (this.models.update(f)) this.applyAppearance();
  }

  /**
   * Scope policy (lib/scope.ts), a few times a second and whenever its inputs change: sets each point's `aShow` flag
   * (distance from the camera focus, selection/related/filter exemptions) and tallies what is actually drawn for the HUD
   * (in scope, not filtered out, not behind the Earth, inside the view). The Earth's own occlusion stays exact per frame in
   * the point shader; here it is only counted.
   */
  private refreshScope(wall: number): boolean {
    let cyc = this.scopeCycle;
    if (cyc) {
      // inputs changed mid-cycle: finish this cycle (the flags it has written stay valid), then start the next at once
      if (this.scopeDirty) this.scopePending = true;
      this.scopeDirty = false;
    } else {
      if (!this.scopeDirty && !this.scopePending && wall - this.lastScopeAt < 125) return false;
      this.scopeDirty = this.scopePending = false;
      this.lastScopeAt = wall;
      cyc = this.beginScopeCycle();
    }
    // a time slice per frame (about 5% of the last frame, 2 to 8 ms, checked every SCOPE_CHUNK points; always at least one
    // chunk), so the cost of the policy does not grow with the catalogue: a catalogue under one chunk is scanned in one frame
    const t0 = performance.now();
    const sliceMs = Math.min(8, Math.max(2, 50 / Math.max(1, this.fps)));
    do {
      const part = cyc.sets[cyc.phase];
      const to = Math.min(part.n, cyc.at + SCOPE_CHUNK);
      const r = scanScope(part.input, cyc.at, to);
      cyc.total += r.total;
      cyc.rendered += r.rendered;
      if (r.changed) part.set.show.needsUpdate = true;
      cyc.at = to;
      if (cyc.at >= part.n) {
        cyc.phase++;
        cyc.at = 0;
      }
    } while (cyc.phase < cyc.sets.length && performance.now() - t0 < sliceMs);
    if (cyc.phase >= cyc.sets.length) {
      this.scopeCounts = { rendered: cyc.rendered, total: cyc.total };
      this.scopeCycle = null;
    } else this.scopeCycle = cyc;
    return true;
  }

  /**
   * Capture what one scope cycle needs (the camera focus, radius and view matrix are fixed for the whole cycle, so a slice
   * never mixes two policies) and resolve the special ids (hovered, selected, followed, related) of each point set.
   */
  private beginScopeCycle(): ScopeCycle {
    const f = this.frameInfo;
    // the hierarchy decides (lib/scope.ts): objects listed under the focus body or one of its ancestors
    this.scopeFocus = this.focusBody();
    const bodies = scopeBodies(this.scopeFocus);
    const earthIn = bodies.has('EARTH'); // every SGP4 object and every pad is the Earth's
    const dynSystem = new Uint8Array(this.dynIds.length);
    this.dynIds.forEach((id, i) => {
      const rec = this.recs.get(id);
      dynSystem[i] = !rec || inScope({ parent: listedParent(rec), keep: false, kind: rec.kind }, bodies) ? 1 : 0;
    });
    const m = this.scopeMatrix.multiplyMatrices(this.rcam.projectionMatrix, this.rcam.matrixWorldInverse).elements.slice();
    const occluded = this.occ; // the slots built by prepareRender this frame: every drawn body
    const cones = this.discCones;
    const discHidden = (x: number, y: number, z: number) => hiddenByDisc(x, y, z, cones);
    const exemptIds = [this.selectedId, this.hoverId, this.followId];
    const keepIds = new Set(this.ctx.focus);
    if (this.hoverId) keepIds.add(this.hoverId);
    // the bodies follow the same hierarchy (lib/scope.ts `bodyInScope`, applied per frame in prepareRender): kept are the
    // selection, related, hovered and followed body and, with an only / text term, the bodies the search lets through
    this.scopeBodySet = bodies;
    const active = queryActive(this.query);
    const bodyKeep = new Set<string>();
    for (const id of this.bodyIds) {
      const rec = this.recs.get(id);
      if (keepIds.has(id) || id === this.selectedId || id === this.followId || (active && rec && classify(rec, this.query, this.ctx) === 'show')) bodyKeep.add(id);
    }
    this.bodyKeep = bodyKeep;
    // `keepFlags`: 1 = a filter lets the object through. `exemptFlags`: 1 = launch vehicle, stage or capsule. The selected,
    // hovered and followed point, the ones a filter lets through and the flagged ones in flight get aShow = 2, which the
    // point shader and pickAll never hide over a small body's disc; every other point (related, labelled, pads, ground
    // stations) is scoped in by `keep` but hides over a small disc like the cloud
    const part = (set: PointSet, ids: readonly string[], system: Uint8Array | null, systemAll: boolean, keepFlags: Uint8Array | null, exemptFlags: Uint8Array | null) => {
      const special = this.specialsFor(set, ids, keepIds, exemptIds);
      const input: ScopeScanInput = {
        world: set.pos.world, fixed: set.pos.fixed, spinCos: f.spin.cos, spinSin: f.spin.sin, shift: set.pos.shift,
        rel: set.pos.attr.array as Float32Array, size: set.size.array as Float32Array, show: set.show.array as Float32Array,
        keep: keepFlags, exempt: exemptFlags, special, system, systemAll, mode: this.scopeMode, m, occluded, discHidden,
        showExempt: SHOW_EXEMPT, inFlightKm: RE + IN_FLIGHT_KM,
      };
      return { set, n: ids.length, input };
    };
    return {
      phase: 0, at: 0, total: 0, rendered: 0,
      sets: [
        part(this.sats, this.propagator.ids, null, earthIn, this.satKeep, this.satExempt),
        part(this.dyn, this.dynIds, dynSystem, true, this.dynKeep, this.dynExempt),
        part(this.pads, this.launches.map((l) => l.entityId), null, earthIn, null, null),
      ],
    };
  }

  /** The `SPECIAL_*` byte array of a point set; only resolved again when its ids or the special ids change. */
  private specialsFor(set: PointSet, ids: readonly string[], keepIds: ReadonlySet<string>, exemptIds: readonly (string | null)[]): Uint8Array {
    const key = `${[...keepIds].join('|')}#${exemptIds.join('|')}`;
    const c = this.specialCache.get(set);
    if (c && c.ids === ids && c.n === ids.length && c.key === key) return c.out;
    const out = c && c.out.length === ids.length ? c.out : new Uint8Array(ids.length);
    markSpecials(ids, out, keepIds, exemptIds);
    this.specialCache.set(set, { ids, n: ids.length, key, out });
    return out;
  }

  private updateDyn(t: number): void {
    const pos = this.dyn.pos, size = this.dyn.size;
    const replaced = this.models.spriteHidden;
    for (let i = 0; i < this.dynIds.length; i++) {
      const ok = this.worldPos(this.dynIds[i], t, this.tmp);
      if (ok) pos.setXYZ(i, this.tmp.x, this.tmp.y, this.tmp.z);
      size.setX(i, ok && !(replaced.size && replaced.has(this.dynIds[i])) ? this.dynBaseSize[i] : 0);
    }
    size.needsUpdate = true;
  }

  /** Selected ring + dot (exact main-thread position), hover ring, ISS live-fix marker. */
  private updateHighlights(t: number): void {
    const { hi, tmp } = this;
    const set = (i: number, ok: boolean, size: number, color: THREE.Color, glyph: number) => {
      hi.size.setX(i, ok ? size : 0);
      hi.color.setXYZ(i, color.r, color.g, color.b);
      hi.glyph.setX(i, glyph);
      if (ok) hi.pos.setXYZ(i, tmp.x, tmp.y, tmp.z);
    };
    const sel = this.selectedId ? this.recs.get(this.selectedId) : undefined;
    const here = !!sel && sel.id === this.fp?.id; // the camera stands at the selection: no ring, dot or label on top of it
    const ok = !!sel && !here && this.worldPos(sel.id, t, tmp);
    this.selOk = ok;
    const c = sel ? this.palette.colors[colorKeyOf(sel)] : this.palette.accent;
    // a drawn 3D model replaces the sprite; a model larger than the ring is its own selection cue
    const replaced = !!sel && this.models.spriteHidden.has(sel.id);
    const ringOff = !!sel && this.models.ringHidden.has(sel.id);
    set(0, ok && !ringOff, 26, this.palette.accent, GLYPH_ID.ring);
    // sat-cloud points of the selected sat are hidden, so redraw it here at its exact position
    set(1, ok && !!sel && isSgp4(sel) && !replaced, POINT_SIZE[sel ? colorKeyOf(sel) : 'satellites'] + 3, c, GLYPH_ID.dot);

    const hov = this.hoverId && this.hoverId !== this.selectedId ? this.pointPos(this.hoverId, tmp) : false;
    set(2, hov, 18, this.palette.colors.stations, GLYPH_ID.ring);

    let fixOk = false;
    const fix = this.issFix;
    if (fix && clock.snapshot().mode === 'live' && Date.now() - fix.t < 20_000) {
      const f = geodeticToFixed({ lat: fix.latitude * DEG, lon: fix.longitude * DEG, alt: fix.altitudeKm }, EARTH);
      const g = gmstRad(t);
      tmp.set(f[0] * Math.cos(g) - f[1] * Math.sin(g), f[0] * Math.sin(g) + f[1] * Math.cos(g), f[2]);
      fixOk = true;
    }
    set(3, fixOk, 15, this.palette.colors.ground, GLYPH_ID.diamond);
    hi.size.needsUpdate = hi.color.needsUpdate = hi.glyph.needsUpdate = true;
  }

  private updateOverlays(t: number, wall: number): void {
    const centre = this.frameCentre;
    for (const [id, o] of this.overlays) {
      const rec = this.recs.get(id);
      if (rec) o.update(graph, rec, t, wall, this.overlayRoles.get(id) ?? 'child', centre);
    }
    const po = this.pathOverlay, rec = this.pathOverlayId ? this.recs.get(this.pathOverlayId) : undefined;
    if (po && rec) this.pathStatus = po.update(graph, rec, t, wall, this.overlays.get(rec.id)?.hasOrbit ?? false, centre);
    this.traverseOverlay?.update(t);
  }

  /** Project the selected path's phase boundaries to the screen for the label layer. */
  private updatePathLabels(): void {
    const cb = this.cb.onPathLabels;
    if (!cb) return;
    const labels: PathLabel[] = [];
    if (this.pathStatus.active && this.pathOverlay) {
      const w = this.container.clientWidth, h = this.container.clientHeight;
      const o = this.frameInfo.origin;
      for (const l of this.pathOverlay.phaseLabels(this.frameInfo.spin)) {
        const p = this.tmp2.set(l.x - o.x, l.y - o.y, l.z - o.z); // camera-relative, float64 until here
        if (this.occludedRel(p.x, p.y, p.z)) continue;
        p.project(this.rcam);
        if (p.z > 1 || p.z < -1 || Math.abs(p.x) > 1.05 || Math.abs(p.y) > 1.05) continue;
        labels.push({ text: l.text, x: (p.x * 0.5 + 0.5) * w, y: (1 - (p.y * 0.5 + 0.5)) * h });
      }
    }
    if (labels.length || this.hadPathLabels) cb(labels);
    this.hadPathLabels = labels.length > 0;
  }

  // ------------------------------------------------------------------ object labels (lib/labels.ts decides, scene/LabelLayer.ts draws)

  /** Names next to objects (the LABELS toggle). Off: nothing is projected and nothing is drawn. */
  setLabelsEnabled(on: boolean): void {
    this.labelsOn = on;
    this.labelsDirty = true;
  }

  /** Ids with `render.label: true` that are not bodies (bodies have their own pass, `labelBody`). */
  private featuredIds(): Set<string> {
    let set = this.labelFeatured;
    if (!set) {
      set = this.labelFeatured = new Set();
      for (const rec of this.recs.values()) if (rec.render?.label === true && !this.bodyIds.has(rec.id)) set.add(rec.id);
    }
    return set;
  }

  /** Clip-space key of point `i` of `set` for the label scan: distance from the screen centre in NDC, or -1 when it is not drawn. */
  private labelKey(set: PointSet, i: number, m: ArrayLike<number>): number {
    if ((set.size.array as Float32Array)[i] <= 0 || (set.show.array as Float32Array)[i] < 0.5) return -1; // filtered out, scoped out, replaced by a model
    const wd = set.pos.world;
    if (wd[i * 3] === 0 && wd[i * 3 + 1] === 0 && wd[i * 3 + 2] === 0) return -1; // no position
    const rel = set.pos.attr.array as Float32Array;
    const x = rel[i * 3], y = rel[i * 3 + 1], z = rel[i * 3 + 2];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    if (!inView(cx, cy, cw) || this.occ(x, y, z) || this.discHiddenPoint(set, i, x, y, z)) return -1;
    return Math.hypot(cx / cw, cy / cw);
  }

  /** Is point `i` of `set` not drawn because it is over a small, far body (the shader's `aShow` test)? Its label goes with it. */
  private discHiddenPoint(set: PointSet, i: number, x: number, y: number, z: number): boolean {
    return (set.show.array as Float32Array)[i] < SHOW_EXEMPT_MIN && hiddenByDisc(x, y, z, this.discCones);
  }

  private addLabelCand(sat: boolean, i: number, id: string, feat: boolean): void {
    let c = this.labelCands[this.labelCandN];
    if (!c) c = this.labelCands[this.labelCandN] = { sat, i, id, text: '', feat };
    c.sat = sat;
    c.i = i;
    c.id = id;
    c.feat = feat;
    c.text = labelText(this.recs.get(id)?.name ?? id);
    this.labelCandN++;
  }

  /**
   * Which point objects may carry a label, ~7 times a second (positions are re-projected every frame by `updateLabels`).
   * With a filter active: the objects it lets through that are drawn, in view and not hidden behind a body; entities with
   * `render.label` always qualify, the others (satellites) are thinned to the `LABEL_SCAN_KEEP` nearest the screen centre
   * per point set. Without a filter: only the `render.label` entities.
   */
  private scanLabelCands(wall: number, m: ArrayLike<number>): void {
    if (!this.labelsDirty && wall - this.lastLabelScanAt < 150) return;
    this.labelsDirty = false;
    this.lastLabelScanAt = wall;
    this.labelCandN = 0;
    const feat = this.featuredIds();
    const sel = this.selectedId;
    if (!queryActive(this.query)) {
      for (const id of feat) {
        if (id === sel) continue;
        const si = this.satIndex.get(id);
        if (si !== undefined) {
          if (this.labelKey(this.sats, si, m) >= 0) this.addLabelCand(true, si, id, true);
          continue;
        }
        const di = this.dynIndex.get(id);
        if (di !== undefined && this.labelKey(this.dyn, di, m) >= 0) this.addLabelCand(false, di, id, true);
      }
      return;
    }
    const scan = (sat: boolean, set: PointSet, ids: readonly string[], keep: Uint8Array) => {
      const n = Math.min(ids.length, keep.length);
      if (this.labelKeys.length < n) {
        this.labelKeys = new Float32Array(n);
        this.labelIdx = new Int32Array(n);
      }
      let found = 0;
      for (let i = 0; i < n; i++) {
        if (keep[i] !== 1 || ids[i] === sel) continue;
        const key = this.labelKey(set, i, m);
        if (key < 0) continue;
        if (feat.has(ids[i])) this.addLabelCand(sat, i, ids[i], true);
        else {
          this.labelKeys[found] = key;
          this.labelIdx[found++] = i;
        }
      }
      const k = selectNearest(this.labelKeys, found, LABEL_SCAN_KEEP, 2, this.labelPick, this.labelCounts);
      for (let j = 0; j < k; j++) {
        const i = this.labelIdx[this.labelPick[j]];
        this.addLabelCand(sat, i, ids[i], false);
      }
    };
    scan(true, this.sats, this.propagator.ids, this.satKeep);
    scan(false, this.dyn, this.dynIds, this.dynKeep);
  }

  /** Every frame: project the labelled objects, let the planner choose and place them, hand the result to the DOM layer. */
  private updateLabels(wall: number): void {
    const cb = this.cb.onLabels;
    if (!cb) return;
    const plan = this.labelPlan;
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!this.labelsOn || w < 1 || h < 1) {
      if (this.hadLabels) cb(plan.out, 0);
      this.hadLabels = false;
      return;
    }
    const m = this.labelM.multiplyMatrices(this.rcam.projectionMatrix, this.rcam.matrixWorldInverse).elements;
    this.scanLabelCands(wall, m);
    plan.begin();
    this.labelW = w;
    this.labelH = h;

    // bodies: their own pass (not points); the name fades as the disc grows
    this.celestial.eachBody(this.labelBody);

    const sel = this.selectedId, hov = this.hoverId;
    // the selection (drawn from the highlight set whatever it is); a selected body is a body label
    if (sel && this.selOk && !this.bodyIds.has(sel)) {
      const a = this.hi.pos.attr;
      this.projectLabel(a.getX(0), a.getY(0), a.getZ(0), sel, labelText(this.recs.get(sel)?.name ?? sel), 'selected', 14);
    }
    for (let n = 0; n < this.labelCandN; n++) {
      const c = this.labelCands[n];
      const set = c.sat ? this.sats : this.dyn;
      if ((c.sat ? this.propagator.ids[c.i] : this.dynIds[c.i]) !== c.id) continue; // the catalogue changed since the scan
      if ((set.size.array as Float32Array)[c.i] <= 0) continue;
      const rel = set.pos.attr.array as Float32Array;
      if (c.id !== hov && this.discHiddenPoint(set, c.i, rel[c.i * 3], rel[c.i * 3 + 1], rel[c.i * 3 + 2])) continue; // its icon is not drawn over a small body's disc
      this.projectLabel(rel[c.i * 3], rel[c.i * 3 + 1], rel[c.i * 3 + 2], c.id, c.text, c.id === hov ? 'hover' : c.feat ? 'featured' : 'satellite', 9, labelHome(this.recs.get(c.id)));
    }
    const n = plan.plan(w, h);
    cb(plan.out, n);
    this.hadLabels = n > 0;
  }

  /** Add a label for the camera-relative point (x, y, z) unless it is out of view or behind a body. */
  private projectLabel(x: number, y: number, z: number, id: string, text: string, cls: LabelClass, dx: number, home = ''): void {
    const m = this.labelM.elements;
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    if (!inView(cx, cy, cw) || this.occ(x, y, z)) return;
    this.labelPlan.add(id, text, cls, (cx / cw * 0.5 + 0.5) * this.labelW, (0.5 - cy / cw * 0.5) * this.labelH, dx, 1, 0, 0, '', home);
  }

  /** One body for the label pass (a bound arrow function: no closure per frame). Only bodies whose entity says `render.label`. */
  private readonly labelBody = (entityId: string, c: readonly [number, number, number], radiusKm: number, k: number): void => {
    const rec = this.recs.get(entityId);
    const o = this.frameInfo.origin;
    const x = c[0] - o.x, y = c[1] - o.y, z = c[2] - o.z; // camera-relative, float64
    const dist = Math.hypot(x, y, z), r = radiusKm * k;
    if (dist <= r * 1.02) return;
    const rpx = apparentRadiusPx(dist, r, this.lensFov, this.labelH);
    // the centre is inside the body's own occluder sphere: test a point just in front of its near surface instead
    const s = 1 - (r * 1.02) / dist;
    if (this.occ(x * s, y * s, z * s)) return;
    const m = this.labelM.elements;
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cw <= 0) return;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12], cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const sx = (cx / cw * 0.5 + 0.5) * this.labelW, sy = (0.5 - cy / cw * 0.5) * this.labelH;
    // every drawn body's disc, labelled or not: the planner keeps smaller labels off it (lib/labels.ts)
    this.labelPlan.addDisc(entityId, sx, sy, rpx);
    const opacity = bodyLabelOpacity(rpx);
    if (!rec || rec.render?.label !== true || opacity <= 0 || !inView(cx, cy, cw)) return;
    const cls: LabelClass = entityId === this.selectedId ? 'selected' : entityId === this.hoverId ? 'hover' : 'body';
    const parent = rec.parentId && this.recs.get(rec.parentId)?.parentId ? rec.parentId : ''; // a moon: its label waits until it clears the planet
    const rank = (this.pickMetaCache ??= pickMeta(this.recs.values())).ranks.get(entityId) ?? 0;
    this.labelPlan.add(entityId, rec.name, cls, sx, sy, Math.min(rpx, 120) + 7, opacity, rpx, rank, parent);
  };
}
