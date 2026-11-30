// @ts-check

/**
 * Helper to create typed ControllerError rejections.
 * @param {import('./types').ControllerErrorCode} code
 * @param {string} message
 */
function createControllerError(code, message) {
  const err = new Error(message);
  // @ts-ignore
  err.code = code;
  return err;
}

export class FakeElevatorMotorController {
  /**
   * @param {Partial<import('./types').ControllerConfig>} [customConfig]
   */
  constructor(customConfig = {}) {
    /** @type {import('./types').ControllerConfig} */
    this._config = Object.freeze({
      floors: customConfig.floors ?? [0, 1, 2, 3, 4, 5],
      floorHeightsMeters: customConfig.floorHeightsMeters ?? {
        0: 0,
        1: 3.5,
        2: 7.0,
        3: 10.5,
        4: 14.0,
        5: 17.5,
      },
      maxSpeedMetersPerSec: customConfig.maxSpeedMetersPerSec ?? 2.0,
      maxAccelMetersPerSec2: customConfig.maxAccelMetersPerSec2 ?? 1.2,
      maxEmergencyDecelMetersPerSec2: customConfig.maxEmergencyDecelMetersPerSec2 ?? 4.0,
    });

    /** @type {import('./types').Motion} */
    this._motion = 'stopped';
    /** @type {import('./types').Mode} */
    this._mode = 'normal';
    /** @type {number | null} */
    this._currentFloor = this._config.floors[0];
    /** @type {number | null} */
    this._destinationFloor = null;
    this._positionMeters = this._config.floorHeightsMeters[this._currentFloor];
    this._speedMetersPerSec = 0;
    this._brakeEngaged = true;
    /** @type {import('./types').Fault[]} */
    this._activeFaults = [];

    /** @type {Map<string, Set<Function>>} */
    this._listeners = new Map();

    // Internal simulation loop tracking
    this._intervalId = null;
    this._lastTickMs = 0;
    this._activeMove = null; // { resolve, reject, maxSpeed, cleanupAbort }
    this._activeStopResolvers = [];
  }

  // ---- State (read-only, synchronous) ------------------------------------

  getState() {
    return Object.freeze({
      motion: this._motion,
      mode: this._mode,
      currentFloor: this._currentFloor,
      destinationFloor: this._destinationFloor,
      positionMeters: Number(this._positionMeters.toFixed(3)),
      speedMetersPerSec: Number(this._speedMetersPerSec.toFixed(3)),
      brakeEngaged: this._brakeEngaged,
      activeFaults: [...this._activeFaults],
      timestampMs: Date.now(),
    });
  }

  getMotion() {
    return this._motion;
  }

  getDestinationFloor() {
    return this._destinationFloor;
  }

  getCurrentFloor() {
    return this._currentFloor;
  }

  getConfig() {
    return this._config;
  }

  // ---- Control (async, reject with ControllerError) ----------------------

  /**
   * @param {number} floor
   * @param {{ maxSpeedMetersPerSec?: number, signal?: AbortSignal }} [options]
   */
  goToFloor(floor, options = {}) {
    if (!this._config.floors.includes(floor)) {
      return Promise.reject(createControllerError('invalid_floor', `Floor ${floor} does not exist.`));
    }
    if (this._mode === 'fault') {
      return Promise.reject(createControllerError('faulted', 'Controller is in fault mode.'));
    }
    if (this._mode !== 'normal' && this._mode !== 'maintenance') {
      return Promise.reject(createControllerError('invalid_mode', `Cannot move in mode: ${this._mode}`));
    }
    if (this._motion !== 'stopped' || this._activeMove) {
      return Promise.reject(createControllerError('already_moving', 'Elevator is already moving.'));
    }

    const targetHeight = this._config.floorHeightsMeters[floor];
    if (Math.abs(this._positionMeters - targetHeight) < 0.01) {
      this._currentFloor = floor;
      this._emit('arrived', { floor });
      this._emitState();
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        return reject(createControllerError('aborted', 'Move aborted before start.'));
      }

      const modeCap = this._mode === 'maintenance'
        ? this._config.maxSpeedMetersPerSec * 0.4
        : this._config.maxSpeedMetersPerSec;
      const requestedMax = options.maxSpeedMetersPerSec ?? modeCap;
      const effectiveMaxSpeed = Math.min(requestedMax, modeCap);

      const onAbort = () => {
        this.stop().catch(() => {});
        this._rejectActiveMove('aborted', 'Move aborted via AbortSignal.');
      };

      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this._destinationFloor = floor;
      this._brakeEngaged = false;
      this._motion = targetHeight > this._positionMeters ? 'moving_up' : 'moving_down';
      this._activeMove = {
        resolve,
        reject,
        maxSpeed: effectiveMaxSpeed,
        isStopping: false,
        cleanupAbort: () => options.signal?.removeEventListener('abort', onAbort),
      };

      this._emitState();
      this._startLoop();
    });
  }

  stop() {
    if (this._motion === 'stopped') {
      return Promise.resolve();
    }

    if (this._activeMove && !this._activeMove.isStopping) {
      this._activeMove.isStopping = true;
      this._rejectActiveMove('interrupted', 'Move interrupted by stop().');
    }

    return new Promise((resolve) => {
      this._activeStopResolvers.push(resolve);
      this._startLoop();
    });
  }

  emergencyStop() {
    this._stopLoop();
    this._speedMetersPerSec = 0;
    this._motion = 'stopped';
    this._brakeEngaged = true;
    this._destinationFloor = null;
    this._updateCurrentFloorFromPosition();

    const prevMode = this._mode;
    this._mode = 'emergency_stopped';

    if (this._activeMove) {
      this._rejectActiveMove('interrupted', 'Move interrupted by emergencyStop().');
    }
    this._resolveAllStopWaiters();

    if (prevMode !== 'emergency_stopped') {
      this._emit('emergencyStopped', { reason: 'command' });
    }
    this._emitState();
    return Promise.resolve();
  }

  resetEmergencyStop() {
    if (this._mode !== 'emergency_stopped' || this._activeFaults.length > 0) {
      return Promise.reject(
        createControllerError('invalid_mode', 'Cannot reset E-Stop unless in emergency_stopped with no active faults.')
      );
    }
    this._mode = 'normal';
    this._emitState();
    return Promise.resolve();
  }

  clearFault() {
    if (this._activeFaults.length > 0) {
      return Promise.reject(createControllerError('faulted', 'Active fault condition has not been resolved.'));
    }
    if (this._mode === 'fault') {
      this._mode = 'normal';
      this._emitState();
    }
    return Promise.resolve();
  }

  /**
   * @param {'normal' | 'maintenance'} mode
   */
  setMode(mode) {
    if (this._motion !== 'stopped') {
      return Promise.reject(createControllerError('invalid_mode', 'Must be stopped to change mode.'));
    }
    if (mode !== 'normal' && mode !== 'maintenance') {
      return Promise.reject(createControllerError('invalid_mode', `Unsupported mode: ${mode}`));
    }
    this._mode = mode;
    this._emitState();
    return Promise.resolve();
  }

  // ---- Events ------------------------------------------------------------

  on(event, listener) {
    if (!this._listeners.has(event)) {
      this._listeners.set(event, new Set());
    }
    this._listeners.get(event).add(listener);
    return () => this._listeners.get(event)?.delete(listener);
  }

  waitForMotion(motion, options = {}) {
    if (this._motion === motion) {
      return Promise.resolve(this.getState());
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      const unsub = this.on('stateChanged', (state) => {
        if (state.motion === motion) {
          if (timer) clearTimeout(timer);
          unsub();
          resolve(state);
        }
      });

      if (options.timeoutMs != null) {
        timer = setTimeout(() => {
          unsub();
          reject(createControllerError('timeout', `Timed out waiting for motion: ${motion}`));
        }, options.timeoutMs);
      }
    });
  }

  // ---- Simulation Helper Methods (for testing faults in UI) --------------

  /**
   * Simulates a hardware fault (for UI fault testing).
   * @param {import('./types').FaultCode} code
   * @param {string} message
   */
  simulateFault(code, message) {
    const fault = { code, message, timestampMs: Date.now() };
    this._activeFaults.push(fault);
    this._stopLoop();
    this._speedMetersPerSec = 0;
    this._motion = 'stopped';
    this._brakeEngaged = true;
    this._destinationFloor = null;
    this._mode = 'fault';

    if (this._activeMove) {
      this._rejectActiveMove('faulted', `Fault raised: ${code}`);
    }
    this._resolveAllStopWaiters();
    this._emit('faultRaised', { fault });
    this._emitState();
  }

  /** Clears simulated hardware fault triggers so clearFault() can succeed. */
  resolveSimulatedFaultConditions() {
    this._activeFaults = [];
  }

  // ---- Internal Physics Loop ---------------------------------------------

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
    const dt = Math.min((now - this._lastTickMs) / 1000, 0.1);
    this._lastTickMs = now;

    const prevPos = this._positionMeters;
    const accel = this._config.maxAccelMetersPerSec2;

    // Case 1: Controlled stop in progress
    if (!this._activeMove && this._motion !== 'stopped') {
      const dir = Math.sign(this._speedMetersPerSec);
      const nextSpeed = this._speedMetersPerSec - dir * accel * dt;
      if (Math.sign(nextSpeed) !== dir || Math.abs(nextSpeed) < 0.02) {
        this._speedMetersPerSec = 0;
        this._motion = 'stopped';
        this._brakeEngaged = true;
        this._destinationFloor = null;
        this._updateCurrentFloorFromPosition();
        this._stopLoop();
        this._resolveAllStopWaiters();
      } else {
        this._speedMetersPerSec = nextSpeed;
        this._positionMeters += this._speedMetersPerSec * dt;
        this._checkFloorCrossings(prevPos, this._positionMeters);
      }
      this._emitState();
      return;
    }

    // Case 2: Active goToFloor move
    if (this._activeMove && this._destinationFloor !== null) {
      const targetPos = this._config.floorHeightsMeters[this._destinationFloor];
      const remaining = targetPos - this._positionMeters;
      const dir = Math.sign(remaining);
      const dist = Math.abs(remaining);

      // Stopping distance v^2 / (2a)
      const stoppingDist = (this._speedMetersPerSec ** 2) / (2 * accel);

      if (dist <= 0.015 && Math.abs(this._speedMetersPerSec) < 0.25) {
        // Arrived!
        const arrivedFloor = this._destinationFloor;
        this._positionMeters = targetPos;
        this._speedMetersPerSec = 0;
        this._motion = 'stopped';
        this._brakeEngaged = true;
        this._currentFloor = arrivedFloor;
        this._destinationFloor = null;
        this._stopLoop();

        const move = this._activeMove;
        this._activeMove = null;
        move.cleanupAbort();

        this._emit('arrived', { floor: arrivedFloor });
        this._emitState();
        move.resolve();
        return;
      }

      // Accelerate or decelerate smoothly toward target
      if (dist <= stoppingDist + 0.05) {
        // Decelerate
        const desiredSpeed = dir * Math.max(0.15, Math.sqrt(2 * accel * dist));
        this._speedMetersPerSec += Math.sign(desiredSpeed - this._speedMetersPerSec) * Math.min(Math.abs(desiredSpeed - this._speedMetersPerSec), accel * dt);
      } else {
        // Accelerate up to maxSpeed
        const targetVel = dir * this._activeMove.maxSpeed;
        const deltaV = targetVel - this._speedMetersPerSec;
        this._speedMetersPerSec += Math.sign(deltaV) * Math.min(Math.abs(deltaV), accel * dt);
      }

      this._positionMeters += this._speedMetersPerSec * dt;
      this._checkFloorCrossings(prevPos, this._positionMeters);
      this._emitState();
    }
  }

  _checkFloorCrossings(prevPos, currPos) {
    let exactFloor = null;
    for (const floor of this._config.floors) {
      const h = this._config.floorHeightsMeters[floor];
      if (Math.abs(currPos - h) < 0.08) {
        exactFloor = floor;
      }
      const crossedUp = prevPos < h && currPos >= h;
      const crossedDown = prevPos > h && currPos <= h;
      if ((crossedUp || crossedDown) && floor !== this._destinationFloor) {
        this._emit('floorPassed', { floor });
      }
    }
    this._currentFloor = exactFloor;
  }

  _updateCurrentFloorFromPosition() {
    for (const floor of this._config.floors) {
      if (Math.abs(this._positionMeters - this._config.floorHeightsMeters[floor]) < 0.08) {
        this._currentFloor = floor;
        return;
      }
    }
    this._currentFloor = null;
  }

  _rejectActiveMove(code, message) {
    if (!this._activeMove) return;
    const move = this._activeMove;
    this._activeMove = null;
    move.cleanupAbort();
    move.reject(createControllerError(code, message));
  }

  _resolveAllStopWaiters() {
    const waiters = this._activeStopResolvers.splice(0);
    waiters.forEach((res) => res());
  }

  _emitState() {
    this._emit('stateChanged', this.getState());
  }

  _emit(event, payload) {
    this._listeners.get(event)?.forEach((fn) => fn(payload));
  }
}
