import { useEffect } from 'react';

const supportsNativeScrollTimeline = () =>
  typeof window !== 'undefined' &&
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('(animation-timeline: view()) and (animation-range: entry)');

/**
 * Cross-platform scroll-reveal fallback for browsers without CSS View Timelines
 * (iOS Safari < 26, older Android WebView, Firefox).
 *
 * All work is batched in one requestAnimationFrame and uses IntersectionObserver only:
 * no synchronous getBoundingClientRect() reads inside MutationObserver callbacks, so adding
 * batches of gallery cards cannot cause layout thrash on weak phones.
 */
export function useScrollReveal(routeKey: string) {
  // Top reading progress bar fallback for browsers without CSS scroll-driven animations
  // (iOS Safari < 26, older Android WebView, Firefox). Native-capable browsers use the
  // zero-JS `animation-timeline: scroll(root)` rule in index.css instead.
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const supportsScrollProgress =
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('animation-timeline: scroll(root)');
    if (supportsScrollProgress) return;

    const root = document.documentElement;
    let rafId: number | null = null;
    const updateProgress = () => {
      rafId = null;
      const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, window.scrollY / maxScroll)) : 0;
      root.style.setProperty('--scroll-progress', ratio.toFixed(4));
    };
    const onScroll = () => {
      if (rafId === null) rafId = requestAnimationFrame(updateProgress);
    };

    updateProgress();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [routeKey]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const root = document.documentElement;
    const reducedMq = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (reducedMq.matches) {
      delete root.dataset.jsReveal;
      return;
    }

    if (supportsNativeScrollTimeline() || !('IntersectionObserver' in window)) {
      delete root.dataset.jsReveal;
      return;
    }

    root.dataset.jsReveal = '1';

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            observer.unobserve(entry.target);
          }
        }
      },
      {
        rootMargin: '0px 0px -6% 0px',
        threshold: 0.06,
      }
    );

    const observedSet = new WeakSet<Element>();
    let pending: HTMLElement[] = [];
    let rafId: number | null = null;

    const flush = () => {
      rafId = null;
      const batch = pending;
      pending = [];
      for (const el of batch) {
        if (observedSet.has(el)) continue;
        observedSet.add(el);
        observer.observe(el);
      }
    };

    const enqueue = (el: HTMLElement) => {
      if (observedSet.has(el)) return;
      pending.push(el);
      if (rafId === null) rafId = requestAnimationFrame(flush);
    };

    document.querySelectorAll<HTMLElement>('.scroll-reveal').forEach(enqueue);

    let mutationObserver: MutationObserver | null = null;
    if ('MutationObserver' in window && document.body) {
      mutationObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          mutation.addedNodes.forEach((node) => {
            if (!(node instanceof HTMLElement)) return;
            if (node.classList.contains('scroll-reveal')) enqueue(node);
            node.querySelectorAll<HTMLElement>('.scroll-reveal').forEach(enqueue);
          });
        }
      });
      mutationObserver.observe(document.body, { childList: true, subtree: true });
    }

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      mutationObserver?.disconnect();
      observer.disconnect();
      delete root.dataset.jsReveal;
    };
  }, [routeKey]);
}
