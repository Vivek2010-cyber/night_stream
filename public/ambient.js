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

  // ------------------------------------------------------ interactive canvas
  const canvas = document.getElementById('bg-canvas');
  if (canvas && !reduceMotion.matches) {
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const pointer = { x: -9999, y: -9999, active: false };
      let width = 0;
      let height = 0;
      let particles = [];
      let raf = 0;

      const buildParticles = () => {
        const count = Math.max(26, Math.min(72, Math.round((width * height) / 26000)));
        particles = Array.from({ length: count }, () => ({
          x: Math.random() * width,
          y: Math.random() * height,
          vx: (Math.random() - 0.5) * 0.22,
          vy: (Math.random() - 0.5) * 0.22,
          r: Math.random() * 1.5 + 0.6,
          hue: Math.random() > 0.5 ? '139, 108, 255' : '45, 212, 255',
          phase: Math.random() * Math.PI * 2,
        }));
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
        buildParticles();
      };

      const draw = (time) => {
        ctx.clearRect(0, 0, width, height);

        for (const p of particles) {
          // Gentle drift + tiny wave so the field feels alive.
          p.x += p.vx + Math.sin(time * 0.00025 + p.phase) * 0.06;
          p.y += p.vy + Math.cos(time * 0.00022 + p.phase) * 0.05;

          if (p.x < -20) p.x = width + 20;
          if (p.x > width + 20) p.x = -20;
          if (p.y < -20) p.y = height + 20;
          if (p.y > height + 20) p.y = -20;

          if (pointer.active) {
            const dx = pointer.x - p.x;
            const dy = pointer.y - p.y;
            const dist = Math.hypot(dx, dy);
            if (dist > 0 && dist < 170) {
              const pull = (1 - dist / 170) * 0.018;
              p.x += dx * pull;
              p.y += dy * pull;
            }
          }
        }

        // Constellation lines between nearby particles.
        for (let i = 0; i < particles.length; i += 1) {
          const a = particles[i];
          for (let j = i + 1; j < particles.length; j += 1) {
            const b = particles[j];
            const dx = a.x - b.x;
            const dy = a.y - b.y;
            const distSq = dx * dx + dy * dy;
            if (distSq > 128 * 128) continue;
            const dist = Math.sqrt(distSq);
            const alpha = (1 - dist / 128) * 0.16;
            ctx.strokeStyle = `rgba(160, 170, 210, ${alpha.toFixed(3)})`;
            ctx.lineWidth = 0.7;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
          }
        }

        // Brighter links and glow around the cursor.
        if (pointer.active) {
          const glow = ctx.createRadialGradient(pointer.x, pointer.y, 0, pointer.x, pointer.y, 150);
          glow.addColorStop(0, 'rgba(139, 108, 255, 0.10)');
          glow.addColorStop(1, 'rgba(139, 108, 255, 0)');
          ctx.fillStyle = glow;
          ctx.beginPath();
          ctx.arc(pointer.x, pointer.y, 150, 0, Math.PI * 2);
          ctx.fill();

          for (const p of particles) {
            const dx = p.x - pointer.x;
            const dy = p.y - pointer.y;
            const dist = Math.hypot(dx, dy);
            if (dist > 170) continue;
            ctx.strokeStyle = `rgba(139, 170, 255, ${((1 - dist / 170) * 0.32).toFixed(3)})`;
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            ctx.moveTo(pointer.x, pointer.y);
            ctx.lineTo(p.x, p.y);
            ctx.stroke();
          }
        }

        // Particles.
        for (const p of particles) {
          ctx.fillStyle = `rgba(${p.hue}, 0.72)`;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        }

        raf = window.requestAnimationFrame(draw);
      };

      const start = () => {
        if (!raf) raf = window.requestAnimationFrame(draw);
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
