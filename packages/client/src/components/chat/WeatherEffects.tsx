// Chat: Dynamic Weather Effects — ambient particles
// that change based on roleplay weather + time of day
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { SceneShelter } from "@marinara-engine/shared";
import {
  advanceWeatherFrameClock,
  WEATHER_SLOW_FRAME_MS,
  WEATHER_TARGET_FRAME_MS,
  weatherFrameSteps,
} from "../../lib/weather-frame-clock";
import { usePageActivity } from "../../hooks/use-page-activity";
import { useReducedAmbientEffects } from "../../hooks/use-reduced-ambient-effects";
import { useChatCovered, useWindowInUse } from "../../hooks/use-scene-pause";
import { isOnDeviceModelWriting, useChatStore } from "../../stores/chat.store";
import { useUIStore } from "../../stores/ui.store";
import {
  advanceSnowParticle,
  AmbientSkyRenderer,
  ambientWindAt,
  createLightningStrike,
  createWeatherParticle,
  deriveMoonPhase,
  drawLightningBolt,
  drawLightningFlash,
  clampWeatherTuning,
  drawWeatherParticle,
  effectiveParticleCount,
  fadeWeatherParticlesForConfig,
  paintedSkyStill,
  paintedTimeRenderConfig,
  paintedWeatherRenderConfig,
  resolveWeatherRenderConfig,
  shelterWeatherRenderConfig,
  stillPaintedSky,
  weatherPictureMoves,
  WIND_RESPONSE,
  type LightningStrike,
  type WeatherParticle,
  type WeatherRenderConfig,
} from "../../lib/weather-renderer";

const MAX_CANVAS_DPR = 1;
const MAX_CANVAS_PIXELS = 1920 * 1080;
const FIREFLY_COUNT = 10;
/** Until new weather shows: the worker starts, and then its particles fade in for a second. */
const FADE_IN_MS = 2_000;

interface WeatherEffectsProps {
  weather?: string | null;
  timeOfDay?: string | null;
  /** World tracker date text; drives the lunar phase. */
  worldDate?: string | null;
  showCelestial?: boolean;
  /** Stands still for a reason of the chat's own, such as a Game's generation or typing on a phone. */
  paused?: boolean;
  /** "indoors": the weather stays outside (only its colour and lightning light come in). */
  shelter?: SceneShelter;
  /** The chat background is a weather version of this weather, so the picture already shows it. */
  paintedWeather?: boolean;
  /**
   * The chat background is a time of day version of this time (the night picture at night), so the
   * picture already has its sky and light: no tint, sun, moon or stars are drawn over it.
   */
  paintedTime?: boolean;
  /**
   * The window stencil of the painted background (an alpha PNG address on this server) and the
   * background's own zoom. With it, the weather is drawn in full but shows only through the glass.
   */
  windowMask?: { url: string; scale?: number } | null;
}

/** The stencil address once the picture has loaded, so a missing stencil never hides the weather. */
function useLoadedMask(url: string | null): string | null {
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    if (!url) return;
    let alive = true;
    const img = new Image();
    img.onload = () => {
      if (alive) setLoaded(url);
    };
    img.onerror = () => {
      if (alive) setLoaded(null);
    };
    img.src = url;
    return () => {
      alive = false;
    };
  }, [url]);
  return url && loaded === url ? loaded : null;
}

// Main component

export function WeatherEffects({
  weather,
  timeOfDay,
  worldDate,
  showCelestial = true,
  paused: pausedByChat = false,
  shelter = "",
  paintedWeather = false,
  paintedTime = false,
  windowMask = null,
}: WeatherEffectsProps) {
  const reduceAmbientEffects = useReducedAmbientEffects();
  // A painted weather version counts as indoors unless the scene is known to be outdoors.
  const indoors = shelter === "indoors" || (paintedWeather && shelter !== "outdoors");
  // Behind the glass: the painted room has a window stencil, so the full weather falls only there.
  const maskUrl = useLoadedMask(paintedWeather && shelter !== "outdoors" ? (windowMask?.url ?? null) : null);
  const masked = !!maskUrl;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const particlesRef = useRef<WeatherParticle[]>([]);
  const frameRef = useRef<number>(0);
  const workerRef = useRef<Worker | null>(null);
  const resumeFallbackRef = useRef<(() => void) | null>(null);
  const [workerFailed, setWorkerFailed] = useState(false);

  const config = useMemo(() => {
    const resolved = resolveWeatherRenderConfig(weather, timeOfDay);
    // Only the windows show (often a sixth of the screen), so three times the falling weather keeps
    // the glass as busy as the open screen would be.
    const shown = masked
      ? paintedSkyStill(resolved)
        ? stillPaintedSky(resolved)
        : { ...resolved, count: Math.min(400, resolved.count * 3) }
      : paintedWeather
        ? paintedWeatherRenderConfig(resolved, shelter)
        : shelterWeatherRenderConfig(resolved, shelter);
    // A time of day version already has its own sky, masked or not.
    return paintedTime ? paintedTimeRenderConfig(shown) : shown;
  }, [weather, timeOfDay, shelter, paintedWeather, paintedTime, masked]);
  const moonPhase = useMemo(() => deriveMoonPhase(worldDate), [worldDate]);
  const storedTuning = useUIStore((s) => s.weatherTuning);
  const tuning = useMemo(() => clampWeatherTuning(storedTuning), [storedTuning]);
  // The render loops read these through refs so a world-state update flows
  // into the living canvas as a crossfade instead of remounting it.
  const configRef = useRef(config);
  configRef.current = config;
  const moonPhaseRef = useRef(moonPhase);
  moonPhaseRef.current = moonPhase;
  const tuningRef = useRef(tuning);
  tuningRef.current = tuning;

  // Worker path: push config changes as messages; the worker crossfades.
  useEffect(() => {
    workerRef.current?.postMessage({ type: "config", config, moonPhase });
    resumeFallbackRef.current?.();
  }, [config, moonPhase]);
  useEffect(() => {
    workerRef.current?.postMessage({ type: "tuning", tuning });
    resumeFallbackRef.current?.();
  }, [tuning]);

  // Render when we have particles, celestial bodies, or time-based ambient effects
  const shouldDrawCelestial = showCelestial && config.celestial !== "none";
  const shouldRender =
    !reduceAmbientEffects &&
    (config.count > 0 ||
      config.addFireflies ||
      shouldDrawCelestial ||
      config.sceneActive ||
      // Indoors nothing falls, but the weather's colour and lightning still reach the room.
      (indoors && config.lightning));

  // In a window that is not in use, and in a chat under a panel or an editor, the weather stands still and its last
  // frame stays. New weather fades in first, or it would stand there with nothing to see.
  const windowInUse = useWindowInUse();
  const covered = useChatCovered(canvasRef, shouldRender);
  const pageVisible = usePageActivity();
  const [fadedInConfig, setFadedInConfig] = useState<WeatherRenderConfig | null>(null);
  useEffect(() => {
    if (!pageVisible) return;
    const timer = window.setTimeout(() => setFadedInConfig(config), FADE_IN_MS);
    return () => window.clearTimeout(timer);
  }, [config, pageVisible]);
  const paused = pausedByChat || (fadedInConfig === config && (covered || !windowInUse));
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    workerRef.current?.postMessage({ type: "visibility", hidden: document.hidden || paused });
    resumeFallbackRef.current?.();
  }, [paused]);

  // A model on this device needs the same processor and graphics chip: half the drawings while it writes.
  const frameMs = useChatStore(isOnDeviceModelWriting) ? WEATHER_SLOW_FRAME_MS : WEATHER_TARGET_FRAME_MS;
  const frameMsRef = useRef(frameMs);
  frameMsRef.current = frameMs;

  useEffect(() => {
    workerRef.current?.postMessage({ type: "rate", frameMs });
  }, [frameMs]);

  useEffect(() => {
    if (!shouldRender) return;

    const canvas = canvasRef.current;
    if (!canvas) return;

    if (!workerFailed && typeof Worker !== "undefined" && "transferControlToOffscreen" in canvas) {
      let worker: Worker | null = null;
      let resizeObserver: ResizeObserver | null = null;
      let visibilityHandler: (() => void) | null = null;
      let readinessTimer: ReturnType<typeof window.setTimeout> | null = null;

      // Deferring the irreversible transfer also makes this safe under React's
      // development StrictMode effect probe: its first mount is cleaned up
      // before the canvas ownership changes.
      const initializeTimer = window.setTimeout(() => {
        const rect = canvas.parentElement?.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return;

        worker = new Worker(new URL("../../workers/weather-effects.worker.ts", import.meta.url), { type: "module" });
        workerRef.current = worker;
        const failWorker = () => setWorkerFailed(true);
        worker.onerror = failWorker;
        worker.onmessage = (event: MessageEvent<{ type?: string }>) => {
          if (event.data.type === "render-error") {
            failWorker();
            return;
          }
          if (event.data.type !== "ready") return;
          if (readinessTimer !== null) window.clearTimeout(readinessTimer);

          const getScale = (width: number, height: number) => {
            const pixelBudgetScale = Math.sqrt(MAX_CANVAS_PIXELS / (width * height));
            return Math.min(window.devicePixelRatio || 1, MAX_CANVAS_DPR, pixelBudgetScale);
          };
          try {
            const offscreen = canvas.transferControlToOffscreen();
            worker?.postMessage(
              {
                type: "init",
                canvas: offscreen,
                config: configRef.current,
                moonPhase: moonPhaseRef.current,
                tuning: tuningRef.current,
                showCelestial,
                width: rect.width,
                height: rect.height,
                scale: getScale(rect.width, rect.height),
              },
              [offscreen],
            );
          } catch {
            failWorker();
            return;
          }

          resizeObserver = new ResizeObserver((entries) => {
            const size = entries[0]?.contentRect;
            if (!size || size.width <= 0 || size.height <= 0) return;
            worker?.postMessage({
              type: "resize",
              width: size.width,
              height: size.height,
              scale: getScale(size.width, size.height),
            });
          });
          if (canvas.parentElement) resizeObserver.observe(canvas.parentElement);

          visibilityHandler = () =>
            worker?.postMessage({ type: "visibility", hidden: document.hidden || pausedRef.current });
          document.addEventListener("visibilitychange", visibilityHandler);
          visibilityHandler();
          worker?.postMessage({ type: "rate", frameMs: frameMsRef.current });
        };
        readinessTimer = window.setTimeout(failWorker, 3_000);
      }, 0);

      return () => {
        window.clearTimeout(initializeTimer);
        if (readinessTimer !== null) window.clearTimeout(readinessTimer);
        resizeObserver?.disconnect();
        if (visibilityHandler) document.removeEventListener("visibilitychange", visibilityHandler);
        if (workerRef.current === worker) workerRef.current = null;
        worker?.terminate();
      };
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let running = true;
    const renderer = new AmbientSkyRenderer();
    let activeConfig: WeatherRenderConfig = configRef.current;
    renderer.setConfig(activeConfig, moonPhaseRef.current);
    renderer.setTuning(tuningRef.current);
    let lightningAlpha = 0; // for lightning flash
    let lightningStrike: LightningStrike | null = null;
    let boltAlpha = 0;
    let nextLightning = activeConfig.lightning ? 200 + Math.random() * 400 : Infinity;
    let frameCount = 0;
    let previousFrameTime = 0;
    let accumulatedFrameTime = 0;

    let canvasScale = 1;
    let resizePending = false;
    // A resize clears the bitmap: the next callback draws, whatever the clock says, so the page never shows it empty.
    let repaint = true;
    const resize = () => {
      // Resizing clears the bitmap, but a paused animation cannot repaint it.
      // Keep its frozen frame until rendering resumes (community fix #5814).
      if (document.hidden || pausedRef.current) {
        resizePending = true;
        return;
      }
      resizePending = false;
      const rect = canvas.parentElement?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const pixelBudgetScale = Math.sqrt(MAX_CANVAS_PIXELS / (rect.width * rect.height));
      canvasScale = Math.min(window.devicePixelRatio || 1, MAX_CANVAS_DPR, pixelBudgetScale);
      canvas.width = Math.max(1, Math.round(rect.width * canvasScale));
      canvas.height = Math.max(1, Math.round(rect.height * canvasScale));
      repaint = true;
      ctx.setTransform(canvasScale, 0, 0, canvasScale, 0, 0);
      renderer.resize(rect.width, rect.height);
    };
    resize();
    const onResize = () => {
      resize();
      ensureFallbackRunning();
    };
    window.addEventListener("resize", onResize);
    // A restart of the browser's graphics process empties the canvas too.
    canvas.oncontextrestored = onResize;

    // Initialize particles — use CSS pixel dimensions (not canvas resolution)
    particlesRef.current = [];
    const w = canvas.width / canvasScale;
    const h = canvas.height / canvasScale;

    const initialCount = effectiveParticleCount(activeConfig, tuningRef.current);
    for (let i = 0; i < initialCount; i++) {
      particlesRef.current.push(createWeatherParticle(activeConfig.type, w, h, false, tuningRef.current));
    }
    if (activeConfig.addFireflies) {
      for (let i = 0; i < FIREFLY_COUNT; i++) {
        particlesRef.current.push(createWeatherParticle("firefly", w, h));
      }
    }

    const tick = (timestamp: number) => {
      if (!running) return;
      if (lightningAlpha > 0 && (document.hidden || pausedRef.current)) {
        // The last drawing stays on screen, and it must not be the white of a flash: draw once more without it.
        lightningAlpha = 0;
        repaint = true;
      } else if (document.hidden || pausedRef.current) {
        previousFrameTime = timestamp;
        accumulatedFrameTime = 0;
        frameRef.current = 0;
        return;
      }

      if (previousFrameTime === 0) previousFrameTime = timestamp;
      const elapsed = Math.min(100, timestamp - previousFrameTime);
      previousFrameTime = timestamp;
      const targetMs = frameMsRef.current;
      const frameStep = advanceWeatherFrameClock(accumulatedFrameTime, elapsed, targetMs);
      accumulatedFrameTime = frameStep.accumulatedMs;
      if (!frameStep.shouldDraw && !repaint) {
        frameRef.current = requestAnimationFrame(tick);
        return;
      }
      repaint = false;
      const frameScale = frameStep.shouldDraw ? weatherFrameSteps(frameStep.frameElapsedMs, targetMs) : 0;

      const cw = canvas.width / canvasScale;
      const ch = canvas.height / canvasScale;
      ctx.clearRect(0, 0, cw, ch);
      frameCount += frameScale;

      // Adopt world-state changes without remounting: the renderer crossfades
      // the sky, particles turn over gradually below.
      if (renderer.setConfig(configRef.current, moonPhaseRef.current)) {
        activeConfig = configRef.current;
        fadeWeatherParticlesForConfig(particlesRef.current, activeConfig);
        if (activeConfig.lightning && nextLightning === Infinity) {
          nextLightning = frameCount + 200 + Math.random() * 400;
        } else if (!activeConfig.lightning) {
          nextLightning = Infinity;
        }
      }
      renderer.setTuning(tuningRef.current);
      renderer.advance(frameScale);

      renderer.drawUnder(ctx, frameCount, frameScale);
      renderer.drawBodies(ctx, frameCount, showCelestial);
      renderer.drawOver(ctx, frameCount);

      const tuningNow = tuningRef.current;
      const targetCount = effectiveParticleCount(activeConfig, tuningNow);
      const wind = ambientWindAt(frameCount) * activeConfig.mood.windStrength * tuningNow.wind;
      const particles = particlesRef.current;
      let baseCount = 0;
      for (const p of particles) if (p.type === activeConfig.type) baseCount++;

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.life += frameScale;

        p.x += p.vx * frameScale;
        p.y += p.vy * frameScale;

        // Wobble for organic movement
        if (p.type === "snow") {
          advanceSnowParticle(p, frameCount, frameScale, wind);
        } else {
          if (p.type === "leaf" || p.type === "petal" || p.type === "ash") {
            p.wobble += 0.02 * frameScale;
            p.x += Math.sin(p.wobble) * 0.5 * frameScale;
          }
          if (p.type === "ember") {
            p.wobble += 0.04 * frameScale;
            p.x += Math.sin(p.wobble) * 0.6 * frameScale;
          }
          if (p.type === "firefly") {
            p.wobble += 0.03 * frameScale;
            p.x += Math.sin(p.wobble) * 0.8 * frameScale;
            p.y += Math.cos(p.wobble * 0.7) * 0.4 * frameScale;
          }
          const windResponse = WIND_RESPONSE[p.type];
          if (windResponse) p.x += wind * windResponse * frameScale;
        }

        drawWeatherParticle(ctx, p);

        // Respawn if off-screen or expired. After a weather change, particles
        // of retired types are removed here instead of respawning, so one
        // weather fades out while the next trickles in.
        const offScreen = p.y > ch + 20 || p.y < -20 || p.x > cw + 20 || p.x < -20;
        if (offScreen || p.life > p.maxLife) {
          if (p.type === activeConfig.type && baseCount <= targetCount) {
            particles[i] = createWeatherParticle(p.type, cw, ch, true, tuningNow);
          } else if (p.type === "firefly" && activeConfig.addFireflies) {
            particles[i] = createWeatherParticle("firefly", cw, ch, true);
          } else {
            particles.splice(i, 1);
            if (p.type === activeConfig.type) baseCount--;
          }
        }
      }

      // Trickle the new weather's particles in rather than seeding them all at once.
      if (baseCount < targetCount) {
        const deficit = Math.min(targetCount - baseCount, Math.ceil(2 * frameScale));
        for (let i = 0; i < deficit; i++) {
          particles.push(createWeatherParticle(activeConfig.type, cw, ch, true, tuningNow));
        }
      }
      if (activeConfig.addFireflies) {
        let fireflies = 0;
        for (const p of particles) if (p.type === "firefly") fireflies++;
        if (fireflies < FIREFLY_COUNT) particles.push(createWeatherParticle("firefly", cw, ch, true));
      }

      // Lightning flash (epilepsy-safe: capped alpha, gentle decay, long gap between flashes)
      if (activeConfig.lightning) {
        if (frameCount >= nextLightning) {
          lightningAlpha = 0.45 + Math.random() * 0.15; // soft flash, max 0.6
          nextLightning = frameCount + 400 + Math.random() * 800; // next in ~7-20s at 60fps
          lightningStrike = createLightningStrike(cw, ch);
          boltAlpha = 1;
        }
      }
      if (lightningAlpha > 0 && lightningStrike) {
        drawLightningFlash(ctx, lightningStrike, lightningAlpha, cw, ch);
        if (boltAlpha > 0) {
          drawLightningBolt(ctx, lightningStrike, boltAlpha);
          boltAlpha -= frameScale / 8;
        }
        lightningAlpha *= Math.pow(0.88, frameScale); // gentle decay
        if (lightningAlpha < 0.01) lightningAlpha = 0;
      }

      // A picture that does not move is not drawn again until it changes, is resized or comes back from a pause.
      const moves =
        weatherPictureMoves(activeConfig, showCelestial) ||
        renderer.blending ||
        particles.length > 0 ||
        lightningAlpha > 0;
      frameRef.current = moves ? requestAnimationFrame(tick) : 0;
    };

    const ensureFallbackRunning = () => {
      if (!running || document.hidden || pausedRef.current || frameRef.current !== 0) return;
      if (resizePending) {
        resize();
        const cw = canvas.width / canvasScale;
        const ch = canvas.height / canvasScale;
        particlesRef.current = particlesRef.current.map((particle) =>
          particle.type === "firefly"
            ? createWeatherParticle("firefly", cw, ch)
            : createWeatherParticle(particle.type, cw, ch, false, tuningRef.current),
        );
      }
      frameRef.current = requestAnimationFrame(tick);
    };
    resumeFallbackRef.current = ensureFallbackRunning;
    const onVisibilityChange = ensureFallbackRunning;
    document.addEventListener("visibilitychange", onVisibilityChange);

    ensureFallbackRunning();

    return () => {
      running = false;
      if (frameRef.current !== 0) cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
      if (resumeFallbackRef.current === ensureFallbackRunning) resumeFallbackRef.current = null;
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    // configRef/moonPhaseRef flow config changes into the running loop; only
    // render-target changes rebuild the pipeline.
  }, [shouldRender, showCelestial, workerFailed]);

  const maskScale = windowMask?.scale ?? 1;
  const canvasStyle = useMemo<CSSProperties | undefined>(() => {
    if (!maskUrl) return undefined;
    // Lined up with the background picture: cover, centred, and the same zoom its blur adds.
    const image = `url("${maskUrl}")`;
    return {
      maskImage: image,
      WebkitMaskImage: image,
      maskSize: "cover",
      WebkitMaskSize: "cover",
      maskPosition: "center",
      WebkitMaskPosition: "center",
      maskRepeat: "no-repeat",
      WebkitMaskRepeat: "no-repeat",
      maskMode: "alpha",
      ...(maskScale !== 1 ? { transform: `scale(${maskScale})` } : {}),
    };
  }, [maskUrl, maskScale]);

  if (!shouldRender) return null;

  return (
    <canvas
      key={`${showCelestial ? "celestial" : "particles"}:${workerFailed ? "fallback" : "worker"}`}
      ref={canvasRef}
      className="pointer-events-none absolute inset-0 z-0 h-full w-full [contain:strict]"
      style={canvasStyle}
    />
  );
}
