import { LitElement, html, css, nothing, PropertyValues } from 'lit';
import { property, state } from 'lit/decorators.js';
import { createWebGLContext } from './gl/context.js';
import { createProgram, setUniforms, type ProgramInfo } from './gl/program.js';
import { loadTexture } from './gl/texture.js';
import { createQuad, drawQuad } from './gl/quad.js';
import { get as getEffect } from './registry.js';
import type { EffectDefinition } from './types.js';

/** Maximum device-pixel-ratio for the render canvas. Caps at 2 to avoid
 *  memory blowout on 3×+ mobile screens. */
const MAX_DPR = 2;

/**
 * Global render queue — serialises WebGL renders across all instances
 * so at most one context exists at a time, keeping peak GPU memory low.
 */
let renderQueue: Promise<void> = Promise.resolve();
function enqueueRender(fn: () => Promise<void>): Promise<void> {
  const next = renderQueue.then(fn, fn);
  renderQueue = next;
  return next;
}

/** Public properties that require re-rendering the effect when changed. */
const RENDER_PROPS: ReadonlySet<string> = new Set([
  'effect',
  'dotRadius',
  'gridSize',
  'angleC',
  'angleM',
  'angleY',
  'angleK',
  'showC',
  'showM',
  'showY',
  'showK',
  'intensityK',
  'duotoneColor',
  'angle',
  'dotOffsetX',
  'dotOffsetY',
  'bgColor',
  'angleWarm',
  'angleCool',
  'showWarm',
  'showCool',
  'warmColor',
  'coolColor',
  'blendMode',
  'referenceWidth',
]);

export class SomeShadeImage extends LitElement {
  static override styles = css`
    :host {
      display: block;
      position: relative;
      overflow: hidden;
      max-width: 100%;
    }
    img {
      display: block;
      width: 100%;
      height: auto;
    }
    img.base {
      opacity: 0;
    }
    canvas.snapshot {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      opacity: 0;
      transition: opacity 0.3s ease;
    }
    canvas.snapshot.ready {
      opacity: 1;
    }
  `;

  @property() src = '';
  /** Passed to the inner <img>, so the browser can pick a file that fits. */
  @property() srcset?: string;
  @property() sizes?: string;
  /** Set to "lazy" to hold off the download until the element is near the
   *  viewport. Pair it with width and height so the space is reserved. */
  @property() loading?: 'eager' | 'lazy';
  /** The image's own dimensions. They only set the aspect ratio. */
  @property({ type: Number }) width?: number;
  @property({ type: Number }) height?: number;
  @property() effect = 'halftone-cmyk';
  @property({ type: Number, attribute: 'dot-radius' }) dotRadius = 4;
  @property({ type: Number, attribute: 'grid-size' }) gridSize = 8;
  @property({ type: Number, attribute: 'angle-c' }) angleC = 15;
  @property({ type: Number, attribute: 'angle-m' }) angleM = 75;
  @property({ type: Number, attribute: 'angle-y' }) angleY = 0;
  @property({ type: Number, attribute: 'angle-k' }) angleK = 45;
  @property({ type: Number, attribute: 'show-c' }) showC = 1;
  @property({ type: Number, attribute: 'show-m' }) showM = 1;
  @property({ type: Number, attribute: 'show-y' }) showY = 1;
  @property({ type: Number, attribute: 'show-k' }) showK = 1;
  @property({ type: Number, attribute: 'intensity-k' }) intensityK = 1;
  @property({ attribute: 'duotone-color' }) duotoneColor = '#0099cc';
  @property({ type: Number }) angle = 0;
  @property({ type: Number, attribute: 'dot-offset-x' }) dotOffsetX = 0.5;
  @property({ type: Number, attribute: 'dot-offset-y' }) dotOffsetY = 0.5;
  @property({ attribute: 'bg-color' }) bgColor = '#ffffff';
  @property({ type: Number, attribute: 'angle-warm' }) angleWarm = 15;
  @property({ type: Number, attribute: 'angle-cool' }) angleCool = 75;
  @property({ type: Number, attribute: 'show-warm' }) showWarm = 1;
  @property({ type: Number, attribute: 'show-cool' }) showCool = 1;
  @property({ attribute: 'warm-color' }) warmColor = '#d94010';
  @property({ attribute: 'cool-color' }) coolColor = '#0da699';
  @property({ type: Number, attribute: 'blend-mode' }) blendMode = 1;
  @property({ type: Number, attribute: 'reference-width' }) referenceWidth = 1024;
  @state() private _webglAvailable = true;
  @state() private _snapshotReady = false;
  @state() private _loadFailed = false;

  private _image: HTMLImageElement | null = null;
  private _observer: IntersectionObserver | null = null;
  private _visible = false;
  private _needsRender = false;
  private _requestedSrc = '';

  override render() {
    // src comes last in both: the attributes before it decide how, when and
    // which file the browser fetches.
    if (!this._webglAvailable || this._loadFailed) {
      return html`<img
        alt=""
        width=${this.width ?? nothing}
        height=${this.height ?? nothing}
        loading=${this.loading ?? nothing}
        sizes=${this.sizes ?? nothing}
        srcset=${this.srcset ?? nothing}
        src=${this.src}
      />`;
    }
    // crossorigin matches the texture request in _loadImage, so the browser
    // reuses this download instead of fetching the file a second time.
    return html`
      <img
        class="base"
        alt=""
        crossorigin="anonymous"
        width=${this.width ?? nothing}
        height=${this.height ?? nothing}
        loading=${this.loading ?? nothing}
        @load=${this._onBaseLoad}
        @error=${this._onBaseError}
        sizes=${this.sizes ?? nothing}
        srcset=${this.srcset ?? nothing}
        src=${this.src}
      />
      <canvas
        class="snapshot${this._snapshotReady ? ' ready' : ''}"
      ></canvas>
    `;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this._observer = new IntersectionObserver(
      (entries) => {
        const wasVisible = this._visible;
        this._visible = entries[0]?.isIntersecting ?? false;
        if (this._visible && !wasVisible) {
          // Render if a deferred render is pending, OR if an image loaded
          // but no snapshot was produced yet (catches timing edge-cases
          // where the observer fires before/after _scheduleRender).
          if (this._needsRender || (this._image && !this._snapshotReady)) {
            this._needsRender = false;
            enqueueRender(() => this._renderEffect());
          }
        }
      },
      // Start rendering slightly before the element scrolls into view.
      { rootMargin: '200px' },
    );
    this._observer.observe(this);
  }

  override willUpdate(changed: PropertyValues): void {
    if (changed.has('src') || changed.has('srcset')) {
      // Forget the old image; the base <img> reports the new one on load.
      this._image = null;
      this._requestedSrc = '';
      this._loadFailed = false;
    }
  }

  override updated(changed: PropertyValues): void {
    if (!this._image) return;

    const needsRender = [...changed.keys()].some((k) =>
      RENDER_PROPS.has(k as string),
    );
    if (needsRender) {
      this._scheduleRender();
    }

  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this._observer?.disconnect();
  }

  // ---------------------------------------------------------------------------
  // Image loading
  // ---------------------------------------------------------------------------

  /** Fires again if the browser switches to another srcset candidate. */
  private _onBaseLoad(event: Event): void {
    const base = event.currentTarget as HTMLImageElement;
    this._loadImage(base.currentSrc || base.src);
  }

  /** Without CORS access there is no texture, so show the plain image. */
  private _onBaseError(): void {
    if (!this.src) return;
    console.warn(`[some-shade] Failed to load image: ${this.src}`);
    this._loadFailed = true;
  }

  /**
   * Loads the file the base <img> settled on as the texture source. It's a
   * separate Image because srcset makes the base's naturalWidth report CSS
   * pixels, and the renderer needs the file's real width.
   */
  private _loadImage(src: string): void {
    this._requestedSrc = src;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      // A newer image was asked for while this one loaded.
      if (this._requestedSrc !== src) return;
      this._image = img;
      this._scheduleRender();
    };
    img.onerror = () => {
      console.warn(`[some-shade] Failed to load image: ${src}`);
    };
    img.src = src;
  }

  // ---------------------------------------------------------------------------
  // Render scheduling
  // ---------------------------------------------------------------------------

  private _scheduleRender(): void {
    if (this._visible) {
      enqueueRender(() => this._renderEffect());
    } else {
      this._needsRender = true;
      // Fallback: the IntersectionObserver may not have fired yet for
      // elements already in the viewport at page load.  Check manually
      // after layout so the first visible image isn't stuck unrendered.
      requestAnimationFrame(() => {
        if (this._needsRender && !this._visible) {
          const rect = this.getBoundingClientRect();
          const inViewport =
            rect.bottom >= 0 && rect.top < window.innerHeight;
          if (inViewport) {
            this._visible = true;
            this._needsRender = false;
            enqueueRender(() => this._renderEffect());
          }
        }
      });
    }
  }

  // ---------------------------------------------------------------------------
  // WebGL render → snapshot → tear-down
  // ---------------------------------------------------------------------------

  private async _renderEffect(): Promise<void> {
    if (!this._image) return;

    const effectDef = getEffect(this.effect);
    if (!effectDef) {
      console.warn(`[some-shade] Unknown effect: ${this.effect}`);
      return;
    }

    this._snapshotReady = false;

    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const natW = this._image.naturalWidth;
    const natH = this._image.naturalHeight;

    // Render at display size instead of natural size.
    // A 4000 px image shown at 800 CSS px needs at most 1600 px (at 2× DPR),
    // not 8000 px.  Cap at natural width so we never upscale.
    const displayW = this.clientWidth || natW;
    const renderW = Math.min(Math.round(displayW * dpr), natW);
    const renderH = Math.round(renderW * (natH / natW));

    // Temporary offscreen canvas — not added to the DOM.
    const canvas = document.createElement('canvas');
    canvas.width = renderW;
    canvas.height = renderH;

    const gl = createWebGLContext(canvas);
    if (!gl) {
      this._webglAvailable = false;
      return;
    }

    try {
      const programInfo = createProgram(
        gl,
        effectDef.vertexShader,
        effectDef.fragmentShader,
      );
      gl.useProgram(programInfo.program);

      const textureInfo = loadTexture(gl, this._image);
      const quadBuffer = createQuad(gl, programInfo);

      // Draw
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textureInfo.texture);
      const imageLoc = programInfo.uniformLocations.get('u_image');
      if (imageLoc) gl.uniform1i(imageLoc, 0);

      setUniforms(
        gl,
        programInfo,
        this._getUniformValues(renderW, renderH, dpr),
      );

      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
      const stride = 4 * Float32Array.BYTES_PER_ELEMENT;

      const posLoc = programInfo.attribLocations.get('a_position');
      if (posLoc !== undefined && posLoc !== -1) {
        gl.enableVertexAttribArray(posLoc);
        gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, stride, 0);
      }
      const texLoc = programInfo.attribLocations.get('a_texCoord');
      if (texLoc !== undefined && texLoc !== -1) {
        gl.enableVertexAttribArray(texLoc);
        gl.vertexAttribPointer(
          texLoc,
          2,
          gl.FLOAT,
          false,
          stride,
          2 * Float32Array.BYTES_PER_ELEMENT,
        );
      }

      drawQuad(gl);

      // Eagerly snapshot the WebGL canvas into an ImageBitmap so the pixels
      // are detached from the GL context before loseContext() fires below.
      // drawImage(webglCanvas, ...) in headed Firefox captures only a lazy
      // reference, which goes blank as soon as the context is released.
      const bitmap = await createImageBitmap(canvas);

      const snapshot = this.renderRoot.querySelector<HTMLCanvasElement>('.snapshot');
      if (snapshot) {
        snapshot.width = renderW;
        snapshot.height = renderH;
        const ctx = snapshot.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0);
          this._snapshotReady = true;
        }
      }
      bitmap.close();

      // Release WebGL resources.
      gl.deleteTexture(textureInfo.texture);
      gl.deleteProgram(programInfo.program);
      gl.deleteBuffer(quadBuffer);
    } finally {
      // Always drop the context regardless of success/failure.
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Hide the rendered snapshot momentarily, then fade it back in.
   *  Useful for previewing the loading-blur transition. */
  replayTransition(delay = 500): void {
    if (!this._snapshotReady) return;
    this._snapshotReady = false;
    this.updateComplete.then(() => {
      setTimeout(() => {
        this._snapshotReady = true;
      }, delay);
    });
  }

  private _getUniformValues(
    renderW: number,
    renderH: number,
    dpr: number,
  ): Record<string, number | number[]> {
    const uniforms: Record<string, number | number[]> = {};

    uniforms['u_resolution'] = [renderW, renderH];
    const imageScale = renderW / (this.referenceWidth * dpr);
    uniforms['u_dotRadius'] = this.dotRadius * imageScale;
    uniforms['u_gridSize'] = this.gridSize * imageScale;

    if (this.effect === 'halftone-cmyk') {
      uniforms['u_angleC'] = this.angleC;
      uniforms['u_angleM'] = this.angleM;
      uniforms['u_angleY'] = this.angleY;
      uniforms['u_angleK'] = this.angleK;
      uniforms['u_showC'] = this.showC;
      uniforms['u_showM'] = this.showM;
      uniforms['u_showY'] = this.showY;
      uniforms['u_showK'] = this.showK;
      uniforms['u_intensityK'] = this.intensityK;
    } else if (this.effect === 'halftone-duotone') {
      uniforms['u_duotoneColor'] = this._parseHexColor(this.duotoneColor);
      uniforms['u_angle'] = this.angle;
    } else if (this.effect === 'dot-grid') {
      uniforms['u_dotOffset'] = [this.dotOffsetX, this.dotOffsetY];
      uniforms['u_bgColor'] = this._parseHexColor(this.bgColor);
      uniforms['u_angle'] = this.angle;
    } else if (this.effect === 'technicolor-2strip') {
      uniforms['u_angleWarm'] = this.angleWarm;
      uniforms['u_angleCool'] = this.angleCool;
      uniforms['u_angleK'] = this.angleK;
      uniforms['u_showWarm'] = this.showWarm;
      uniforms['u_showCool'] = this.showCool;
      uniforms['u_showK'] = this.showK;
      uniforms['u_warmColor'] = this._parseHexColor(this.warmColor);
      uniforms['u_coolColor'] = this._parseHexColor(this.coolColor);
      uniforms['u_blendMode'] = this.blendMode;
      uniforms['u_intensityK'] = this.intensityK;
    }

    return uniforms;
  }

  private _parseHexColor(hex: string): number[] {
    const clean = hex.replace('#', '');
    const r = parseInt(clean.substring(0, 2), 16) / 255;
    const g = parseInt(clean.substring(2, 4), 16) / 255;
    const b = parseInt(clean.substring(4, 6), 16) / 255;
    return [r, g, b];
  }
}

if (!customElements.get('some-shade-image')) {
  customElements.define('some-shade-image', SomeShadeImage);
}
