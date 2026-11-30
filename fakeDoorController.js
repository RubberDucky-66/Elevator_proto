// @ts-check

function createDoorError(code, message) {
  const err = new Error(message);
  // @ts-ignore
  err.code = code;
  return err;
}

export class FakeElevatorDoorController {
  /**
   * @param {{ openDurationMs?: number }} [options]
   */
  constructor(options = {}) {
    this._openDurationMs = options.openDurationMs ?? 1400;
    /** @type {'closed' | 'opening' | 'open' | 'closing'} */
    this._state = 'closed';
    this._percentOpen = 0;

    /** @type {Set<Function>} */
    this._listeners = new Set();
    this._intervalId = null;
    this._lastTickMs = 0;
    this._activeCommand = null; // { type: 'open' | 'close', resolve, reject }
    this._obstructed = false;
  }

  // ---- State queries (synchronous, no side effects) ----------------------

  getState() {
    return this._state;
  }

  getPercentOpen() {
    return Math.round(this._percentOpen);
  }

  getPercentClosed() {
    return 100 - this.getPercentOpen();
  }

  getStatus() {
    return Object.freeze({
      state: this._state,
      percentOpen: this.getPercentOpen(),
    });
  }

  isOpen() {
    return this._state === 'open';
  }

  isClosed() {
    return this._state === 'closed';
  }

  isMoving() {
    return this._state === 'opening' || this._state === 'closing';
  }

  // ---- Control -----------------------------------------------------------

  /**
   * @param {{ signal?: AbortSignal }} [options]
   */
  open(options = {}) {
    if (this._state === 'open' && this._percentOpen >= 100) {
      return Promise.resolve();
    }

    if (this._activeCommand) {
      this._rejectActiveCommand('SUPERSEDED', 'Door command superseded by open().');
    }

    this._state = 'opening';
    this._emitStatus();

    return this._runMotion('open', options);
  }

  /**
   * @param {{ signal?: AbortSignal }} [options]
   */
  close(options = {}) {
    if (this._state === 'closed' && this._percentOpen <= 0) {
      return Promise.resolve();
    }

    if (this._activeCommand) {
      this._rejectActiveCommand('SUPERSEDED', 'Door command superseded by close().');
    }

    this._state = 'closing';
    this._emitStatus();

    return this._runMotion('close', options);
  }

  // ---- Observation -------------------------------------------------------

  onChange(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  // ---- Simulation Helper (Obstruction trigger for UI) --------------------

  triggerObstruction() {
    this._obstructed = true;
    // Automatically clear obstruction flag after brief beam break
    setTimeout(() => {
      this._obstructed = false;
    }, 600);
  }

  // ---- Internal Animation Loop -------------------------------------------

  _runMotion(type, options) {
    return new Promise((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        // Per spec: AbortSignal cancels the wait, NOT the physical motion.
        if (!settled) {
          settled = true;
          reject(new Error('Wait aborted'));
        }
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      this._activeCommand = {
        type,
        resolve: () => {
          options.signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            resolve();
          }
        },
        reject: (err) => {
          options.signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            reject(err);
          }
        },
      };

      this._startLoop();
    });
  }

  _startLoop() {
    if (this._intervalId !== null) return;
    this._lastTickMs = Date.now();
    this._intervalId = setInterval(() => this._tick(), 30);
  }

  _stopLoop() {
    if (this._intervalId !== null) {
      clearInterval(this._intervalId);
      this._intervalId = null;
    }
  }

  _tick() {
    const now = Date.now();
    const dt = now - this._lastTickMs;
    this._lastTickMs = now;

    const deltaPercent = (dt / this._openDurationMs) * 100;

    if (this._state === 'opening') {
      this._percentOpen = Math.min(100, this._percentOpen + deltaPercent);
      if (this._percentOpen >= 100) {
        this._percentOpen = 100;
        this._state = 'open';
        this._stopLoop();
        this._emitStatus();
        this._resolveActiveCommand();
        return;
      }
      this._emitStatus();
    } else if (this._state === 'closing') {
      if (this._obstructed) {
        this._obstructed = false;
        this._rejectActiveCommand('OBSTRUCTED', 'Door obstruction detected while closing.');
        // Automatically reverse to open per spec
        this.open().catch(() => {});
        return;
      }

      this._percentOpen = Math.max(0, this._percentOpen - deltaPercent);
      if (this._percentOpen <= 0) {
        this._percentOpen = 0;
        this._state = 'closed';
        this._stopLoop();
        this._emitStatus();
        this._resolveActiveCommand();
        return;
      }
      this._emitStatus();
    }
  }

  _resolveActiveCommand() {
    const cmd = this._activeCommand;
    this._activeCommand = null;
    cmd?.resolve();
  }

  _rejectActiveCommand(code, message) {
    const cmd = this._activeCommand;
    this._activeCommand = null;
    cmd?.reject(createDoorError(code, message));
  }

  _emitStatus() {
    const status = this.getStatus();
    this._listeners.forEach((fn) => fn(status));
  }
}
