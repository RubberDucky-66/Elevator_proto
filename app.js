// @ts-check
import { FakeElevatorMotorController } from './fakeMotorController.js';
import { FakeElevatorDoorController } from './fakeDoorController.js';

const motor = new FakeElevatorMotorController({
  floors: [0, 1, 2, 3, 4, 5],
  floorHeightsMeters: { 0: 0, 1: 3.5, 2: 7.0, 3: 10.5, 4: 14.0, 5: 17.5 },
});
const doors = new FakeElevatorDoorController({ openDurationMs: 1200 });

// Floor display labels
const FLOOR_LABELS = { 0: 'G', 1: '1', 2: '2', 3: '3', 4: '4', 5: '5' };
const formatFloor = (f) => (f === null || f === undefined ? '--' : FLOOR_LABELS[f] ?? String(f));

// DOM References
const floorGridEl = document.getElementById('floor-buttons-grid');
const floorNumberEl = document.getElementById('floor-number');
const interiorFloorLabelEl = document.getElementById('interior-floor-label');
const directionArrowEl = document.getElementById('direction-arrow');
const doorStatusBadgeEl = document.getElementById('door-status-badge');
const modeBadgeEl = document.getElementById('mode-badge');
const telemetryTextEl = document.getElementById('telemetry-text');
const doorLeftEl = document.getElementById('door-left');
const doorRightEl = document.getElementById('door-right');
const queueChipsEl = document.getElementById('queue-chips');
const activeTargetLabelEl = document.getElementById('active-target-label');
const statusBannerEl = document.getElementById('status-banner');

const btnDoorOpen = document.getElementById('btn-door-open');
const btnDoorClose = document.getElementById('btn-door-close');
const btnEstop = document.getElementById('btn-estop');
const btnResetEstop = document.getElementById('btn-reset-estop');
const btnClearFault = document.getElementById('btn-clear-fault');
const btnSimObstruct = document.getElementById('btn-sim-obstruct');
const btnSimFault = document.getElementById('btn-sim-fault');
const btnToggleMaint = document.getElementById('btn-toggle-maint');

/**
 * FIFO Queue of requested floors.
 * Index 0 is always the highest-priority primary target.
 * @type {number[]}
 */
let requestQueue = [];
let activeLegTarget = null;
let isProcessing = false;
let doorDwellTimer = null;

function setStatus(msg) {
  statusBannerEl.textContent = msg;
}

// ---------------------------------------------------------------------------
// 1. Build Floor Buttons (Top to Bottom)
// ---------------------------------------------------------------------------
const floorsDesc = [...motor.getConfig().floors].sort((a, b) => b - a);
const floorButtons = new Map();

for (const floor of floorsDesc) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'floor-btn';
  btn.textContent = formatFloor(floor);
  btn.dataset.floor = String(floor);
  btn.addEventListener('click', () => enqueueFloorRequest(floor));
  floorGridEl.appendChild(btn);
  floorButtons.set(floor, btn);
}

// ---------------------------------------------------------------------------
// 2. FIFO + En-Route Intercept Scheduler
// ---------------------------------------------------------------------------

/**
 * Determines the next stop: either an en-route floor along the path to
 * requestQueue[0], or requestQueue[0] itself.
 */
function pickNextStopTarget() {
  if (requestQueue.length === 0) return null;

  const primaryTarget = requestQueue[0];
  const state = motor.getState();
  const config = motor.getConfig();
  const currentPos = state.positionMeters;
  const primaryPos = config.floorHeightsMeters[primaryTarget];

  if (Math.abs(primaryPos - currentPos) < 0.05) {
    return primaryTarget;
  }

  const goingUp = primaryPos > currentPos;
  // Minimum safe braking distance buffer
  const brakingBuffer = (state.speedMetersPerSec ** 2) / (2 * config.maxAccelMetersPerSec2) + 0.15;

  let bestStop = primaryTarget;
  let bestPos = primaryPos;

  for (let i = 1; i < requestQueue.length; i++) {
    const candidate = requestQueue[i];
    const candidatePos = config.floorHeightsMeters[candidate];

    if (goingUp) {
      const reachable = candidatePos >= currentPos + brakingBuffer;
      const beforePrimary = candidatePos < bestPos;
      if (reachable && beforePrimary) {
        bestStop = candidate;
        bestPos = candidatePos;
      }
    } else {
      const reachable = candidatePos <= currentPos - brakingBuffer;
      const beforePrimary = candidatePos > bestPos;
      if (reachable && beforePrimary) {
        bestStop = candidate;
        bestPos = candidatePos;
      }
    }
  }

  return bestStop;
}

function enqueueFloorRequest(floor) {
  const mode = motor.getState().mode;
  if (mode === 'emergency_stopped' || mode === 'fault') {
    setStatus(`Cannot queue floor ${formatFloor(floor)} while in ${mode} mode.`);
    return;
  }

  // If already stopped at this exact floor with no queue, just open doors
  if (
    requestQueue.length === 0 &&
    motor.getMotion() === 'stopped' &&
    motor.getCurrentFloor() === floor
  ) {
    setStatus(`Already at Floor ${formatFloor(floor)}. Opening doors.`);
    serviceCurrentFloor();
    return;
  }

  if (!requestQueue.includes(floor)) {
    requestQueue.push(floor);
    updateQueueUI();
  }

  // Check if the newly added floor is an en-route stop for an active move
  if (motor.getMotion() !== 'stopped' && activeLegTarget !== null) {
    const betterStop = pickNextStopTarget();
    if (betterStop !== null && betterStop !== activeLegTarget) {
      setStatus(`En-route stop added at Floor ${formatFloor(betterStop)}.`);
      // Interrupt current leg; processQueue loop will immediately pick up betterStop
      motor.stop().catch(() => {});
      return;
    }
  }

  processQueue();
}

async function processQueue() {
  if (isProcessing) return;
  isProcessing = true;

  try {
    while (requestQueue.length > 0) {
      const mode = motor.getState().mode;
      if (mode === 'emergency_stopped' || mode === 'fault') {
        break;
      }

      // Ensure doors are fully closed before moving
      if (!doors.isClosed()) {
        setStatus('Closing doors before departure...');
        try {
          await doors.close();
        } catch (err) {
          if (err.code === 'OBSTRUCTED') {
            setStatus('Door obstruction detected! Re-opening doors.');
            await wait(1200);
            continue;
          }
          break;
        }
      }

      const nextTarget = pickNextStopTarget();
      if (nextTarget === null) break;

      activeLegTarget = nextTarget;
      updateQueueUI();
      setStatus(`Moving to Floor ${formatFloor(nextTarget)} (Primary: ${formatFloor(requestQueue[0])})...`);

      try {
        await motor.goToFloor(nextTarget);
      } catch (err) {
        activeLegTarget = null;
        if (err.code === 'interrupted') {
          // Interrupted intentionally for an en-route stop or stop(); loop re-evaluates
          await motor.waitForMotion('stopped');
          continue;
        }
        setStatus(`Motor error: ${err.message}`);
        break;
      }

      // Arrived at nextTarget! Remove from queue and service doors
      activeLegTarget = null;
      requestQueue = requestQueue.filter((f) => f !== nextTarget);
      updateQueueUI();
      await serviceCurrentFloor();
    }
  } finally {
    isProcessing = false;
    activeLegTarget = null;
    updateQueueUI();
  }
}

async function serviceCurrentFloor() {
  clearTimeout(doorDwellTimer);
  const floor = motor.getCurrentFloor();
  setStatus(`Arrived at Floor ${formatFloor(floor)}. Doors opening.`);

  try {
    await doors.open();
    // Hold doors open briefly for passengers
    await new Promise((resolve) => {
      doorDwellTimer = setTimeout(resolve, 1800);
    });
    if (motor.getState().mode === 'normal' || motor.getState().mode === 'maintenance') {
      await doors.close();
      setStatus('Doors closed. Ready.');
    }
  } catch (err) {
    if (err.code === 'OBSTRUCTED') {
      setStatus('Door beam obstructed! Holding doors open.');
      await wait(1500);
      await doors.close().catch(() => {});
    }
  }
}

function wait(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

// ---------------------------------------------------------------------------
// 3. UI Synchronization Listeners
// ---------------------------------------------------------------------------

function updateQueueUI() {
  // Highlight active buttons
  floorButtons.forEach((btn, floor) => {
    btn.classList.toggle('active', requestQueue.includes(floor));
  });

  queueChipsEl.innerHTML = '';
  if (requestQueue.length === 0) {
    queueChipsEl.innerHTML = '<span class="empty-queue">No pending requests</span>';
    activeTargetLabelEl.textContent = 'Idle';
    return;
  }

  activeTargetLabelEl.textContent =
    activeLegTarget !== null
      ? `Heading to: ${formatFloor(activeLegTarget)}`
      : `Next: ${formatFloor(requestQueue[0])}`;

  requestQueue.forEach((floor, idx) => {
    const chip = document.createElement('span');
    chip.className = idx === 0 ? 'queue-chip primary' : 'queue-chip';
    chip.textContent = idx === 0 ? `${formatFloor(floor)} (1st)` : formatFloor(floor);
    queueChipsEl.appendChild(chip);
  });
}

let lastKnownFloor = motor.getCurrentFloor();

motor.on('stateChanged', (state) => {
  if (state.currentFloor !== null) {
    lastKnownFloor = state.currentFloor;
  }

  const displayFloor = formatFloor(lastKnownFloor);
  floorNumberEl.textContent = displayFloor;
  interiorFloorLabelEl.textContent = displayFloor;

  if (state.motion === 'moving_up') {
    directionArrowEl.textContent = '▲';
  } else if (state.motion === 'moving_down') {
    directionArrowEl.textContent = '▼';
  } else {
    directionArrowEl.textContent = '•';
  }

  modeBadgeEl.textContent = state.mode.replace('_', ' ').toUpperCase();
  modeBadgeEl.className = `mode-badge ${state.mode}`;

  telemetryTextEl.textContent = `${state.positionMeters.toFixed(2)} m | ${state.speedMetersPerSec.toFixed(2)} m/s | Brake: ${state.brakeEngaged ? 'ON' : 'OFF'}`;

  btnResetEstop.disabled = state.mode !== 'emergency_stopped';
  btnClearFault.disabled = state.mode !== 'fault';
});

motor.on('emergencyStopped', () => {
  requestQueue = [];
  activeLegTarget = null;
  updateQueueUI();
  setStatus('EMERGENCY STOP ACTIVATED! Queue cleared. Reset E-Stop to resume.');
});

motor.on('faultRaised', ({ fault }) => {
  requestQueue = [];
  activeLegTarget = null;
  updateQueueUI();
  setStatus(`FAULT [${fault.code}]: ${fault.message}`);
});

doors.onChange((status) => {
  const pct = status.percentOpen;
  doorLeftEl.style.transform = `translateX(-${pct}%)`;
  doorRightEl.style.transform = `translateX(${pct}%)`;

  doorStatusBadgeEl.textContent = status.state.toUpperCase();
  if (status.state === 'open') {
    doorStatusBadgeEl.className = 'door-badge open';
  } else if (status.state === 'closed') {
    doorStatusBadgeEl.className = 'door-badge closed';
  } else {
    doorStatusBadgeEl.className = 'door-badge moving';
  }
});

// ---------------------------------------------------------------------------
// 4. Button Event Bindings
// ---------------------------------------------------------------------------

btnDoorOpen.addEventListener('click', () => {
  if (motor.getMotion() !== 'stopped') {
    setStatus('Cannot open doors while elevator is moving.');
    return;
  }
  clearTimeout(doorDwellTimer);
  setStatus('Opening doors...');
  doors.open().then(() => setStatus('Doors open.')).catch(() => {});
});

btnDoorClose.addEventListener('click', () => {
  clearTimeout(doorDwellTimer);
  setStatus('Closing doors...');
  doors.close()
    .then(() => {
      setStatus('Doors closed.');
      if (requestQueue.length > 0) processQueue();
    })
    .catch((err) => {
      if (err.code === 'OBSTRUCTED') {
        setStatus('Obstruction detected! Doors reversing.');
      }
    });
});

btnEstop.addEventListener('click', () => {
  clearTimeout(doorDwellTimer);
  motor.emergencyStop();
});

btnResetEstop.addEventListener('click', async () => {
  try {
    await motor.resetEmergencyStop();
    setStatus('Emergency stop reset. System in NORMAL mode.');
  } catch (err) {
    setStatus(err.message);
  }
});

btnClearFault.addEventListener('click', async () => {
  try {
    motor.resolveSimulatedFaultConditions();
    await motor.clearFault();
    setStatus('Fault cleared. System in NORMAL mode.');
  } catch (err) {
    setStatus(err.message);
  }
});

btnSimObstruct.addEventListener('click', () => {
  doors.triggerObstruction();
  setStatus('Door beam obstruction triggered.');
});

btnSimFault.addEventListener('click', () => {
  motor.simulateFault('overcurrent', 'Simulated drive motor overcurrent trip.');
});

btnToggleMaint.addEventListener('click', async () => {
  const nextMode = motor.getState().mode === 'maintenance' ? 'normal' : 'maintenance';
  try {
    await motor.setMode(nextMode);
    setStatus(`Switched to ${nextMode.toUpperCase()} mode.`);
  } catch (err) {
    setStatus(err.message);
  }
});
