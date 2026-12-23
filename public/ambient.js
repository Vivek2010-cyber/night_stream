(() => {
  'use strict';

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  // ------------------------------------------------------------------ footer
  const year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());

  // ------------------------------------------------------------ sticky header
  const header = document.querySelector('.topbar');
  const updateHeader = () => {
    if (!header) return;
    header.classList.toggle('is-scrolled', window.scrollY > 12);
  };
  if (header) {
    updateHeader();
    window.addEventListener('scroll', updateHeader, { passive: true });
  }

  // ------------------------------------------------------ pointer spotlight
  let pointerRaf = 0;
  let pendingX = 0;
  let pendingY = 0;
  window.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch') return;
      pendingX = event.clientX;
      pendingY = event.clientY;
      if (pointerRaf) return;
      pointerRaf = window.requestAnimationFrame(() => {
        pointerRaf = 0;
        const x = ((pendingX / window.innerWidth) * 100).toFixed(2);
        const y = ((pendingY / window.innerHeight) * 100).toFixed(2);
        document.documentElement.style.setProperty('--mx', `${x}%`);
        document.documentElement.style.setProperty('--my', `${y}%`);
      });
    },
    { passive: true },
  );

  // ------------------------------------------------------ interactive cosmos
  const canvas = document.getElementById('bg-canvas');
  const root = document.documentElement;
  const TAU = Math.PI * 2;

  if (canvas && !reduceMotion.matches) {
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const pointer = { x: -9999, y: -9999, active: false };
      let width = 0;
      let height = 0;
      let raf = 0;
      let lastFrame = 0;
      let simTime = 0;
      let phase = 'settle';
      let phaseStart = 0;
      let planets = [];
      let holes = [];
      let sparks = [];
      let rings = [];
      let released = false;
      let whiteClass = false;

      const rand = (min, max) => min + Math.random() * (max - min);
      const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

      // Mostly cool amethyst / cyan planets, with a rare warm giant.
      const PALETTE = [
        { rgb: '139, 108, 255', dark: '54, 38, 134' },
        { rgb: '45, 212, 255', dark: '14, 78, 116' },
        { rgb: '124, 156, 255', dark: '43, 60, 148' },
        { rgb: '194, 154, 255', dark: '83, 49, 138' },
        { rgb: '255, 208, 138', dark: '137, 86, 30' },
      ];

      const pickPalette = () => {
        // The warm palette is intentionally rare so it still feels subtle.
        const index = Math.random() < 0.1 ? 4 : Math.floor(Math.random() * 4);
        return PALETTE[index];
      };

      const makePlanet = (x, y, options = {}) => {
        const sizeRoll = Math.random();
        let r;
        // Read as stars/dots first: tiny bodies, with rare slightly larger ones that shine more.
        if (sizeRoll > 0.94) r = rand(2.15, 2.75);
        else if (sizeRoll > 0.72) r = rand(1.3, 1.85);
        else r = rand(0.62, 1.2);

        const palette = options.palette || pickPalette();
        const drift = options.drift ?? 8;

        return {
          x,
          y,
          vx: options.vx ?? rand(-drift, drift),
          vy: options.vy ?? rand(-drift, drift),
          r,
          mass: Math.pow(r / 2.2, 2),
          rgb: palette.rgb,
          dark: palette.dark,
          phase: Math.random() * TAU,
          tilt: rand(-0.55, 0.55),
          ringed: r > 2.05 && Math.random() < 0.45,
          alpha: options.alpha ?? 1,
          fade: options.fade ?? 0,
        };
      };

      const fieldTarget = () =>
        Math.max(22, Math.min(56, Math.round((width * height) / 34000)));

      const setWhiteTheme = (on) => {
        if (root.classList.contains('cosmic-white') === on) return;
        // Flip instantly without letting button/header background transitions lag behind text colors.
        root.classList.add('cosmic-snap');
        root.classList.toggle('cosmic-white', on);
        void root.offsetWidth;
        root.classList.remove('cosmic-snap');
      };

      const clearCosmicClasses = () => {
        setWhiteTheme(false);
        root.classList.remove('cosmic-flood');
        whiteClass = false;
      };

      const resetCosmos = () => {
        clearCosmicClasses();
        const count = fieldTarget();
        planets = Array.from({ length: count }, () => makePlanet(Math.random() * width, Math.random() * height));
        holes = [];
        sparks = [];
        rings = [];
        released = false;
        phase = 'settle';
        phaseStart = simTime;
      };

      const spawnHoles = () => {
        const count = width < 560 ? 1 : 2;
        holes = Array.from({ length: count }, (_, index) => {
          const x =
            count === 1
              ? width * rand(0.36, 0.64)
              : width * (index === 0 ? rand(0.2, 0.35) : rand(0.65, 0.8));
          const y = height * rand(0.28, 0.68);
          return {
            x,
            y,
            vx: rand(-9, 9),
            vy: rand(-6, 6),
            r: rand(5.6, 7.2),
            mass: 1,
            eaten: 0,
            state: 'active',
            spin: rand(0, TAU),
            pulse: 0,
            whiteAlpha: 0,
            releaseAt: undefined,
          };
        });
        rings.push(
          ...holes.map((hole) => ({
            x: hole.x,
            y: hole.y,
            r: hole.r,
            maxR: hole.r * 4.2,
            life: 0,
            maxLife: 0.65,
            rgb: '158, 136, 255',
            width: 1.2,
            alpha: 0.42,
          })),
        );
        phase = 'devour';
        phaseStart = simTime;
      };

      const enterFlood = () => {
        phase = 'flood';
        phaseStart = simTime;
        released = false;
        whiteClass = false;
        // Fade the background to white first, then switch the UI to its light palette.
        root.classList.add('cosmic-flood');

        for (const hole of holes) {
          hole.state = 'white';
          hole.whiteAlpha = 1;
          hole.vx = 0;
          hole.vy = 0;
          rings.push({
            x: hole.x,
            y: hole.y,
            r: hole.r * 1.3,
            maxR: Math.max(width, height) * 0.72,
            life: 0,
            maxLife: 1.35,
            rgb: '255, 224, 164',
            width: 2.4,
            alpha: 0.34,
          });
        }
      };

      const releasePlanets = () => {
        released = true;
        const pushScale = clamp(Math.hypot(width, height) / 950, 0.9, 2);
        for (const hole of holes) {
          hole.releaseAt = simTime;
          const total = hole.eaten;
          for (let index = 0; index < total; index += 1) {
            const angle = (index / Math.max(total, 1)) * TAU + rand(-0.18, 0.18);
            // Fling far across the viewport, not just a tight burst around the white hole.
            const speed = rand(190, 430) * pushScale * (0.85 + Math.random() * 0.3);
            const start = hole.r * 0.95 + rand(2, 6);
            planets.push(
              makePlanet(hole.x + Math.cos(angle) * start, hole.y + Math.sin(angle) * start, {
                vx: Math.cos(angle) * speed + hole.vx,
                vy: Math.sin(angle) * speed + hole.vy,
              }),
            );
          }

          // Bright outward sparks for the burst.
          const sparkCount = 10;
          for (let index = 0; index < sparkCount; index += 1) {
            const angle = Math.random() * TAU;
            const speed = rand(110, 300) * pushScale;
            sparks.push({
              x: hole.x + Math.cos(angle) * hole.r,
              y: hole.y + Math.sin(angle) * hole.r,
              vx: Math.cos(angle) * speed,
              vy: Math.sin(angle) * speed,
              life: 0,
              maxLife: rand(0.45, 0.85),
              rgb: index % 2 ? '255, 224, 164' : '198, 180, 255',
              size: rand(0.7, 1.5),
            });
          }

          rings.push(
            {
              x: hole.x,
              y: hole.y,
              r: hole.r * 1.1,
              maxR: Math.min(Math.max(width, height) * 0.55, 290),
              life: 0,
              maxLife: 1.15,
              rgb: '255, 214, 148',
              width: 2.1,
              alpha: 0.62,
            },
            {
              x: hole.x,
              y: hole.y,
              r: hole.r * 1.1,
              maxR: Math.min(Math.max(width, height) * 0.4, 210),
              life: 0,
              maxLife: 0.9,
              rgb: '143, 118, 255',
              width: 1.5,
              alpha: 0.45,
            },
          );
        }
      };

      // Once the white-hole burst has scattered, fade it into a fresh field of stars for the next cycle.
      const spawnNextGeneration = () => {
        const count = Math.max(fieldTarget(), planets.length);
        for (const planet of planets) planet.fade = -1;
        for (let index = 0; index < count; index += 1) {
          planets.push(
            makePlanet(Math.random() * width, Math.random() * height, {
              alpha: 0,
              fade: 1,
              drift: 7,
            }),
          );
        }
      };

      const spawnCaptureEffects = (hole, planet) => {
        hole.pulse = 1;
        rings.push({
          x: hole.x,
          y: hole.y,
          r: hole.r * 1.1,
          maxR: hole.r * 3.2 + planet.r * 2.5,
          life: 0,
          maxLife: 0.55,
          rgb: planet.rgb,
          width: 1.1,
          alpha: 0.46,
        });

        const count = 4 + Math.round(planet.r * 1.2);
        for (let index = 0; index < count; index += 1) {
          const angle = Math.random() * TAU;
          const speed = rand(18, 58) * (0.75 + planet.r * 0.07);
          sparks.push({
            x: hole.x + Math.cos(angle) * hole.r * 1.25,
            y: hole.y + Math.sin(angle) * hole.r * 1.25,
            vx: Math.cos(angle) * speed,
            vy: Math.sin(angle) * speed,
            life: 0,
            maxLife: rand(0.35, 0.75),
            rgb: planet.rgb,
            size: rand(0.65, 1.6),
          });
        }
      };

      const update = (dt) => {
        // Timeline: calm field -> black holes -> slow devour -> white flood -> release.
        if (phase === 'settle' && simTime - phaseStart > 2100) {
          spawnHoles();
        } else if (phase === 'after' && simTime - phaseStart > 9000) {
          spawnHoles();
        }

        if (phase === 'flood') {
          const elapsed = simTime - phaseStart;
          if (!whiteClass && elapsed > 350) {
            setWhiteTheme(true);
            whiteClass = true;
          }
          if (!released && elapsed > 1050) releasePlanets();
          if (elapsed > 2750) {
            phase = 'release';
            phaseStart = simTime;
            root.classList.remove('cosmic-flood');
          }
        } else if (phase === 'release') {
          const elapsed = simTime - phaseStart;
          for (const hole of holes) {
            hole.whiteAlpha = clamp(1 - elapsed / 2250, 0, 1);
            hole.spin += dt * 1.6;
          }
          // Flip to the dark UI as the slow white fade drops below ~20%, so text stays readable throughout.
          if (whiteClass && elapsed > 1720) {
            setWhiteTheme(false);
            whiteClass = false;
          }
          if (elapsed > 2350) {
            clearCosmicClasses();
            holes = [];
            spawnNextGeneration();
            phase = 'after';
            phaseStart = simTime;
          }
        }

        const gravityOn = phase === 'devour';
        const remaining = planets.length;
        const endgameBoost = remaining <= 4 ? 2.2 : remaining <= 10 ? 1.35 : 1;
        const damping =
          phase === 'devour' || phase === 'flood' || phase === 'release' ? 0.2 : 0.45;

        // Black holes slowly chase their nearest planet, keeping some distance apart.
        if (gravityOn) {
          for (let hi = 0; hi < holes.length; hi += 1) {
            const hole = holes[hi];
            hole.pulse = Math.max(0, hole.pulse - dt * 2.4);

            let target = null;
            let nearest = Infinity;
            for (const planet of planets) {
              const dx = planet.x - hole.x;
              const dy = planet.y - hole.y;
              const distSq = dx * dx + dy * dy;
              if (distSq < nearest) {
                nearest = distSq;
                target = planet;
              }
            }

            if (target) {
              const dx = target.x - hole.x;
              const dy = target.y - hole.y;
              const dist = Math.sqrt(nearest) || 1;
              const chase = 10 * endgameBoost;
              hole.vx += (dx / dist) * chase * dt;
              hole.vy += (dy / dist) * chase * dt;
            }

            for (let hj = 0; hj < holes.length; hj += 1) {
              if (hj === hi) continue;
              const other = holes[hj];
              const dx = hole.x - other.x;
              const dy = hole.y - other.y;
              const dist = Math.hypot(dx, dy) || 1;
              if (dist < 170) {
                const push = (170 - dist) * 0.9;
                hole.vx += (dx / dist) * push * dt;
                hole.vy += (dy / dist) * push * dt;
              }
            }

            const pad = 54;
            if (hole.x < pad) hole.vx += (pad - hole.x) * 0.9 * dt;
            if (hole.x > width - pad) hole.vx -= (hole.x - (width - pad)) * 0.9 * dt;
            if (hole.y < pad) hole.vy += (pad - hole.y) * 0.9 * dt;
            if (hole.y > height - pad) hole.vy -= (hole.y - (height - pad)) * 0.9 * dt;

            const holeDrag = Math.exp(-0.55 * dt);
            hole.vx *= holeDrag;
            hole.vy *= holeDrag;
            const holeSpeed = Math.hypot(hole.vx, hole.vy);
            const maxHoleSpeed = remaining <= 6 ? 30 : 26;
            if (holeSpeed > maxHoleSpeed) {
              hole.vx *= maxHoleSpeed / holeSpeed;
              hole.vy *= maxHoleSpeed / holeSpeed;
            }

            hole.x += hole.vx * dt;
            hole.y += hole.vy * dt;
            hole.spin += dt * (1.5 + hole.mass * 0.25);
          }
        }

        // Planet-to-planet gravity: bigger planets gently bend their neighbours.
        for (let i = 0; i < planets.length; i += 1) {
          const a = planets[i];
          for (let j = i + 1; j < planets.length; j += 1) {
            const b = planets[j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const distSq = dx * dx + dy * dy;
            if (distSq > 230 * 230) continue;
            const soft = distSq + 320;
            const dist = Math.sqrt(soft);
            const pull = (520 / soft) * dt;
            const nx = dx / dist;
            const ny = dy / dist;
            a.vx += nx * pull * b.mass;
            a.vy += ny * pull * b.mass;
            b.vx -= nx * pull * a.mass;
            b.vy -= ny * pull * a.mass;
          }
        }

        // Move planets, pull them toward black holes, and wrap at the edges.
        for (let index = planets.length - 1; index >= 0; index -= 1) {
          const planet = planets[index];

          if (planet.fade) {
            planet.alpha = clamp((planet.alpha ?? 1) + (planet.fade * dt) / 1.9, 0, 1);
            if (planet.alpha <= 0) {
              planets.splice(index, 1);
              continue;
            }
            if (planet.alpha >= 1) planet.fade = 0;
          }

          if (gravityOn) {
            for (const hole of holes) {
              const dx = hole.x - planet.x;
              const dy = hole.y - planet.y;
              const dist = Math.hypot(dx, dy) || 1;
              // Long-range, softened pull: the whole field slowly drains toward the holes.
              const pull = ((12000 * hole.mass * endgameBoost) / (dist + 90)) * dt;
              planet.vx += (dx / dist) * pull;
              planet.vy += (dy / dist) * pull;

              // Accretion drag makes material spiral inward near the horizon.
              if (dist < 700) {
                const drag = Math.exp(-(1 - dist / 700) * 2 * dt);
                planet.vx *= drag;
                planet.vy *= drag;
              }
            }
          }

          if (pointer.active && distTo(pointer.x, pointer.y, planet.x, planet.y) < 190) {
            const dx = pointer.x - planet.x;
            const dy = pointer.y - planet.y;
            const dist = Math.hypot(dx, dy) || 1;
            const pull = Math.pow(1 - dist / 190, 2) * 34 * dt;
            planet.vx += (dx / dist) * pull;
            planet.vy += (dy / dist) * pull;
          }

          planet.vx += Math.sin(simTime * 0.00023 + planet.phase) * 1.6 * dt;
          planet.vy += Math.cos(simTime * 0.00019 + planet.phase * 1.3) * 1.4 * dt;

          const drag = Math.exp(-damping * dt);
          planet.vx *= drag;
          planet.vy *= drag;

          const speed = Math.hypot(planet.vx, planet.vy);
          const speedLimit = phase === 'settle' || phase === 'devour' ? 180 : 900;
          if (speed > speedLimit) {
            planet.vx *= speedLimit / speed;
            planet.vy *= speedLimit / speed;
          }

          planet.x += planet.vx * dt;
          planet.y += planet.vy * dt;

          if (planet.x < -22) planet.x = width + 22;
          else if (planet.x > width + 22) planet.x = -22;
          if (planet.y < -22) planet.y = height + 22;
          else if (planet.y > height + 22) planet.y = -22;

          if (gravityOn) {
            let eaten = false;
            for (const hole of holes) {
              const dx = planet.x - hole.x;
              const dy = planet.y - hole.y;
              const reach = hole.r * 0.95 + planet.r * 0.5 + 10;
              if (dx * dx + dy * dy < reach * reach) {
                hole.eaten += 1;
                hole.mass = Math.min(2.7, hole.mass + 0.04 + planet.mass * 0.008);
                hole.r = Math.min(11.5, hole.r + 0.045 + planet.r * 0.012);
                spawnCaptureEffects(hole, planet);
                planets.splice(index, 1);
                eaten = true;
                break;
              }
            }
            if (eaten) continue;
          }
        }

        if (gravityOn && phase === 'devour' && planets.length === 0) {
          enterFlood();
        }

        // Capture sparks.
        for (let index = sparks.length - 1; index >= 0; index -= 1) {
          const spark = sparks[index];
          spark.life += dt;
          if (spark.life >= spark.maxLife) {
            sparks.splice(index, 1);
            continue;
          }
          spark.x += spark.vx * dt;
          spark.y += spark.vy * dt;
          const slow = Math.exp(-2.4 * dt);
          spark.vx *= slow;
          spark.vy *= slow;
        }

        // Expanding rings.
        for (let index = rings.length - 1; index >= 0; index -= 1) {
          const ring = rings[index];
          ring.life += dt;
          if (ring.life >= ring.maxLife) rings.splice(index, 1);
        }
      };

      function distTo(x1, y1, x2, y2) {
        return Math.hypot(x2 - x1, y2 - y1);
      }

      const drawLinks = (lightBackground) => {
        const maxDist = 104;
        const maxDistSq = maxDist * maxDist;
        for (let i = 0; i < planets.length; i += 1) {
          const a = planets[i];
          for (let j = i + 1; j < planets.length; j += 1) {
            const b = planets[j];
            const dx = a.x - b.x;
            const dy = a.y - b.y;
            const distSq = dx * dx + dy * dy;
            if (distSq > maxDistSq) continue;
            const dist = Math.sqrt(distSq);
            const alpha =
              (1 - dist / maxDist) * (lightBackground ? 0.15 : 0.12) * (a.alpha ?? 1) * (b.alpha ?? 1);
            ctx.strokeStyle = lightBackground
              ? `rgba(58, 48, 108, ${alpha.toFixed(3)})`
              : `rgba(160, 170, 214, ${alpha.toFixed(3)})`;
            ctx.lineWidth = 0.7;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
          }
        }
      };

      const drawPointerField = (lightBackground) => {
        // Halo under the planets.
        const glowColor = lightBackground ? '109, 77, 242' : '139, 108, 255';
        const glow = ctx.createRadialGradient(pointer.x, pointer.y, 0, pointer.x, pointer.y, 155);
        glow.addColorStop(0, `rgba(${glowColor}, ${lightBackground ? 0.12 : 0.1})`);
        glow.addColorStop(1, `rgba(${glowColor}, 0)`);
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(pointer.x, pointer.y, 155, 0, TAU);
        ctx.fill();
      };

      const drawPointerLinks = (lightBackground) => {
        if (!pointer.active) return;
        for (const planet of planets) {
          const dx = planet.x - pointer.x;
          const dy = planet.y - pointer.y;
          const dist = Math.hypot(dx, dy);
          if (dist > 175) continue;
          const alpha = (1 - dist / 175) * (lightBackground ? 0.34 : 0.3);
          ctx.strokeStyle = lightBackground
            ? `rgba(72, 58, 146, ${alpha.toFixed(3)})`
            : `rgba(139, 170, 255, ${alpha.toFixed(3)})`;
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.moveTo(pointer.x, pointer.y);
          ctx.lineTo(planet.x, planet.y);
          ctx.stroke();
        }
      };

      const drawPlanet = (planet, lightBackground) => {
        const { x, y, r, rgb, dark } = planet;
        const alpha = planet.alpha ?? 1;
        if (alpha <= 0.005) return;

        ctx.save();
        ctx.globalAlpha = alpha;

        // Star glow: larger dots glow wider and brighter while keeping a tiny body.
        if (r >= 0.95) {
          const haloScale =
            r >= 2.05
              ? lightBackground
                ? 6.4
                : 8.2
              : r >= 1.3
                ? lightBackground
                  ? 5.2
                  : 6.6
                : lightBackground
                  ? 4.2
                  : 5.4;
          const haloRadius = r * haloScale;
          const halo = ctx.createRadialGradient(x, y, r * 0.2, x, y, haloRadius);
          halo.addColorStop(0, `rgba(${rgb}, ${lightBackground ? 0.34 : 0.52})`);
          halo.addColorStop(0.3, `rgba(${rgb}, ${lightBackground ? 0.12 : 0.2})`);
          halo.addColorStop(1, `rgba(${rgb}, 0)`);
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(x, y, haloRadius, 0, TAU);
          ctx.fill();
        }

        ctx.translate(x, y);

        // Subtle twinkle cross on the bigger dots.
        if (r >= 1.85) {
          const ray = r * (lightBackground ? 2.8 : 3.4);
          const rayAlpha = lightBackground ? 0.32 : 0.5;
          const rayGradient = ctx.createLinearGradient(-ray, 0, ray, 0);
          rayGradient.addColorStop(0, 'rgba(255, 255, 255, 0)');
          rayGradient.addColorStop(0.5, `rgba(255, 255, 255, ${rayAlpha})`);
          rayGradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
          ctx.strokeStyle = rayGradient;
          ctx.lineWidth = 0.7;
          ctx.beginPath();
          ctx.moveTo(-ray, 0);
          ctx.lineTo(ray, 0);
          ctx.moveTo(0, -ray);
          ctx.lineTo(0, ray);
          ctx.stroke();
        }

        if (planet.ringed) {
          ctx.save();
          ctx.rotate(planet.tilt);
          ctx.strokeStyle = `rgba(${rgb}, ${lightBackground ? 0.5 : 0.45})`;
          ctx.lineWidth = Math.max(0.55, r * 0.12);
          ctx.beginPath();
          ctx.ellipse(0, r * 0.1, r * 1.65, r * 0.46, 0, 0.15, Math.PI - 0.15);
          ctx.stroke();
          ctx.restore();
        }

        // Small body with a bright highlight so it reads as a dot, not a planet.
        const body = ctx.createRadialGradient(-r * 0.3, -r * 0.32, r * 0.05, 0, 0, r);
        body.addColorStop(0, 'rgba(255, 255, 255, 1)');
        body.addColorStop(0.36, `rgba(${rgb}, 0.98)`);
        body.addColorStop(1, `rgba(${dark}, ${lightBackground ? 0.95 : 0.9})`);
        ctx.fillStyle = body;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, TAU);
        ctx.fill();

        // Bright core glint.
        if (r >= 0.9) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
          ctx.beginPath();
          ctx.arc(-r * 0.24, -r * 0.26, Math.max(0.32, r * 0.22), 0, TAU);
          ctx.fill();
        }

        ctx.restore();
      };

      const drawRing = (ring) => {
        const progress = clamp(ring.life / ring.maxLife, 0, 1);
        const eased = 1 - Math.pow(1 - progress, 2.2);
        const radius = ring.r + (ring.maxR - ring.r) * eased;
        const alpha = (1 - progress) * ring.alpha;
        ctx.strokeStyle = `rgba(${ring.rgb}, ${alpha.toFixed(3)})`;
        ctx.lineWidth = Math.max(0.5, ring.width * (1 - progress * 0.55));
        ctx.beginPath();
        ctx.arc(ring.x, ring.y, radius, 0, TAU);
        ctx.stroke();
      };

      const drawBlackHole = (hole) => {
        const { x, y, r } = hole;

        // Soft gravity well glow.
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        const haloRadius = r * (5 + hole.pulse * 1.2);
        const halo = ctx.createRadialGradient(x, y, r * 0.8, x, y, haloRadius);
        halo.addColorStop(0, `rgba(139, 108, 255, ${0.22 + hole.pulse * 0.16})`);
        halo.addColorStop(0.35, 'rgba(92, 82, 190, 0.11)');
        halo.addColorStop(0.7, 'rgba(45, 212, 255, 0.04)');
        halo.addColorStop(1, 'rgba(45, 212, 255, 0)');
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(x, y, haloRadius, 0, TAU);
        ctx.fill();

        // Thin accretion arcs.
        ctx.lineCap = 'round';
        const spin = simTime * 0.0014 + hole.spin;
        for (let index = 0; index < 3; index += 1) {
          const radius = r * (1.5 + index * 0.42);
          const start = spin * (1 - index * 0.16) + index * 2.1;
          const span = 1.55 - index * 0.24;
          ctx.strokeStyle =
            index === 0
              ? `rgba(255, 200, 130, ${0.62 - index * 0.12})`
              : `rgba(158, 136, 255, ${0.46 - index * 0.1})`;
          ctx.lineWidth = index === 0 ? 1.25 : 0.9;
          ctx.beginPath();
          ctx.arc(x, y, radius, start, start + span);
          ctx.stroke();
        }

        // Orbiting dust specks.
        for (let index = 0; index < 5; index += 1) {
          const angle = spin * (0.8 + index * 0.12) + index * 1.7;
          const radius = r * (1.75 + (index % 3) * 0.45);
          ctx.fillStyle = `rgba(214, 200, 255, ${0.42 - index * 0.045})`;
          ctx.beginPath();
          ctx.arc(x + Math.cos(angle) * radius, y + Math.sin(angle) * radius, 0.9, 0, TAU);
          ctx.fill();
        }
        ctx.restore();

        // Event horizon.
        ctx.save();
        ctx.shadowColor = 'rgba(139, 108, 255, 0.85)';
        ctx.shadowBlur = 10;
        ctx.fillStyle = '#02030a';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, TAU);
        ctx.fill();
        ctx.restore();

        // Photon rim.
        ctx.strokeStyle = `rgba(196, 178, 255, ${0.55 + hole.pulse * 0.25})`;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.arc(x, y, r + 0.2, 0, TAU);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255, 196, 128, 0.3)';
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.arc(x, y, r + 1.8, spin * 0.7, spin * 0.7 + 1.9);
        ctx.stroke();

        if (hole.pulse > 0.02) {
          ctx.strokeStyle = `rgba(170, 150, 255, ${(hole.pulse * 0.4).toFixed(3)})`;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(x, y, r + (1 - hole.pulse) * 14 + 3, 0, TAU);
          ctx.stroke();
        }
      };

      const drawWhiteHole = (hole) => {
        const alpha = hole.whiteAlpha ?? 1;
        if (alpha <= 0.01) return;

        const x = hole.x;
        const y = hole.y;
        const r = hole.r * (0.72 + 0.28 * alpha);
        const spin = simTime * 0.0012 + hole.spin;

        ctx.save();
        ctx.globalAlpha = alpha;

        // Golden / violet bloom: visible on the white flood and as it fades back.
        const haloRadius = r * 8.5;
        const halo = ctx.createRadialGradient(x, y, r * 0.5, x, y, haloRadius);
        halo.addColorStop(0, 'rgba(255, 255, 255, 0.95)');
        halo.addColorStop(0.18, 'rgba(255, 226, 168, 0.7)');
        halo.addColorStop(0.42, 'rgba(203, 180, 255, 0.3)');
        halo.addColorStop(0.72, 'rgba(176, 151, 255, 0.08)');
        halo.addColorStop(1, 'rgba(176, 151, 255, 0)');
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(x, y, haloRadius, 0, TAU);
        ctx.fill();

        // Radiating light rays.
        ctx.lineCap = 'round';
        const rayCount = 14;
        for (let index = 0; index < rayCount; index += 1) {
          const angle = spin * (index % 2 ? -0.55 : 0.75) + (index / rayCount) * TAU;
          const inner = r * 1.35;
          const outer = r * (index % 3 === 0 ? 5.8 : 3.6 + (index % 4) * 0.45);
          const ray = ctx.createLinearGradient(
            x + Math.cos(angle) * inner,
            y + Math.sin(angle) * inner,
            x + Math.cos(angle) * outer,
            y + Math.sin(angle) * outer,
          );
          ray.addColorStop(0, 'rgba(255, 255, 255, 0.74)');
          ray.addColorStop(0.45, 'rgba(255, 218, 148, 0.32)');
          ray.addColorStop(1, 'rgba(190, 170, 255, 0)');
          ctx.strokeStyle = ray;
          ctx.lineWidth = index % 3 === 0 ? 1.6 : 1;
          ctx.beginPath();
          ctx.moveTo(x + Math.cos(angle) * inner, y + Math.sin(angle) * inner);
          ctx.lineTo(x + Math.cos(angle) * outer, y + Math.sin(angle) * outer);
          ctx.stroke();
        }

        // White-hot core with rings that stay legible on a pale background.
        const core = ctx.createRadialGradient(x, y, 0, x, y, r * 1.12);
        core.addColorStop(0, 'rgba(255, 255, 255, 1)');
        core.addColorStop(0.62, 'rgba(255, 248, 228, 1)');
        core.addColorStop(0.88, 'rgba(255, 214, 140, 0.95)');
        core.addColorStop(1, 'rgba(218, 158, 74, 0)');
        ctx.fillStyle = core;
        ctx.beginPath();
        ctx.arc(x, y, r * 1.12, 0, TAU);
        ctx.fill();

        ctx.strokeStyle = 'rgba(204, 144, 48, 0.85)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(x, y, r * 1.04, 0, TAU);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(109, 77, 242, 0.45)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(x, y, r * 1.32, spin, spin + 2.4);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x, y, r * 1.32, spin + Math.PI, spin + Math.PI + 2.4);
        ctx.stroke();

        ctx.restore();
      };

      const draw = (time) => {
        ctx.clearRect(0, 0, width, height);

        const lightBackground = phase === 'flood' || whiteClass;
        const showLinks = phase === 'settle' || phase === 'devour' || phase === 'after';

        // Faint pointer halo sits under the planets.
        if (pointer.active) drawPointerField(lightBackground);

        if (showLinks) drawLinks(false);

        for (const planet of planets) drawPlanet(planet, lightBackground);

        if (pointer.active) drawPointerLinks(lightBackground);

        for (const ring of rings) drawRing(ring);

        for (const hole of holes) {
          if (hole.state === 'white') drawWhiteHole(hole);
          else drawBlackHole(hole);
        }

        for (const spark of sparks) {
          const life = 1 - spark.life / spark.maxLife;
          ctx.fillStyle = `rgba(${spark.rgb}, ${(life * 0.82).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(spark.x, spark.y, spark.size * (0.45 + 0.55 * life), 0, TAU);
          ctx.fill();
        }
      };

      const resize = () => {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        width = window.innerWidth;
        height = window.innerHeight;
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        resetCosmos();
      };

      const step = (now) => {
        if (!lastFrame) lastFrame = now;
        const dtMs = Math.min(34, Math.max(0, now - lastFrame));
        lastFrame = now;
        simTime += dtMs;
        update(dtMs / 1000);
        draw(now);
        raf = window.requestAnimationFrame(step);
      };

      const start = () => {
        if (!raf) {
          lastFrame = 0;
          raf = window.requestAnimationFrame(step);
        }
      };

      const stop = () => {
        if (raf) window.cancelAnimationFrame(raf);
        raf = 0;
      };

      resize();
      start();

      let resizeTimer = 0;
      window.addEventListener('resize', () => {
        window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(resize, 140);
      });

      window.addEventListener(
        'pointermove',
        (event) => {
          if (event.pointerType === 'touch') return;
          pointer.x = event.clientX;
          pointer.y = event.clientY;
          pointer.active = true;
        },
        { passive: true },
      );

      window.addEventListener('pointerleave', () => {
        pointer.active = false;
      });

      document.addEventListener('pointerleave', () => {
        pointer.active = false;
      });

      document.addEventListener('visibilitychange', () => {
        if (document.hidden) stop();
        else start();
      });
    }
  }

  // --------------------------------------------------------------- reveal
  const revealItems = [...document.querySelectorAll('[data-reveal]')];
  if (revealItems.length) {
    if ('IntersectionObserver' in window && !reduceMotion.matches) {
      document.documentElement.classList.add('reveal-ready');
      revealItems.forEach((item, index) => {
        item.style.transitionDelay = `${Math.min(index * 35, 180)}ms`;
      });
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            entry.target.classList.add('is-visible');
            observer.unobserve(entry.target);
          }
        },
        { threshold: 0.12, rootMargin: '0px 0px -8% 0px' },
      );
      revealItems.forEach((item) => observer.observe(item));
    } else {
      revealItems.forEach((item) => item.classList.add('is-visible'));
    }
  }

  // ------------------------------------------------------ card spotlight
  document.querySelectorAll('.spotlight').forEach((card) => {
    card.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch') return;
      const rect = card.getBoundingClientRect();
      card.style.setProperty('--spot-x', `${event.clientX - rect.left}px`);
      card.style.setProperty('--spot-y', `${event.clientY - rect.top}px`);
    });
  });
})();
