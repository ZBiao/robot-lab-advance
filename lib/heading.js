/** World-frame, increasing-left heading for the virtual base only. */
export class HeadingController {
  revision = 0;
  constructor(speed = 60, initial = 0) { this.current = initial; this.target = initial; this.speed = speed; }
  setTarget(degrees) {
    if (!Number.isFinite(degrees) || degrees < 0 || degrees > 360) throw new RangeError('DOA 角度必须在 0 至 360（含）之间');
    this.revision++;
    this.target = degrees;
  }
  /** Base previews obey the same hard 0–360 limits, including reverse commands. */
  setDirectedTarget(degrees, direction) {
    if (!Number.isFinite(degrees) || degrees < 0 || degrees > 360 || ![0, 1].includes(direction)) throw new RangeError('Invalid base target');
    this.setTarget(degrees);
  }
  tick(dt) {
    if (!Number.isFinite(dt) || dt < 0) throw new RangeError('Invalid time step');
    const delta = this.target - this.current;
    const step = Math.min(Math.abs(delta), this.speed * dt) * Math.sign(delta);
    this.current += step;
    if (Math.abs(delta - step) < 1e-8) { this.current = this.target; }
    return this.current;
  }
  stop() { this.revision++; this.target = this.current; }
}
