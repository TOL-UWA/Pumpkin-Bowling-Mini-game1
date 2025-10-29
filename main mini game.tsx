import { Vector3 } from '@dcl/sdk/math'
import { engine, Name, Transform, pointerEventsSystem, GltfContainer, Entity, VisibilityComponent } from '@dcl/sdk/ecs'

type ThrowState =
  | { phase: 'idle' }
  | { phase: 'forward'; start: Vector3; endX: number; duration: number; elapsed: number; curveSide: number; forceAll: boolean; centerZ: number; targetPin?: Vector3 }

const THROW_SPEED = 6 // meters per second (average along X)
const SECOND_THROW_SPEED = 4 // speed for second throw
const THIRD_THROW_SPEED = 2 // slow speed for third throw
const RETURN_SPEED = 8
const HIT_RADIUS = 0.6
const ARC_HEIGHT = 0.25 // meters vertical arc peak
const CURVE_STRENGTH = 1.2 // meters lateral hook
const ZIGZAG_AMPLITUDE = 2.0 // meters for zigzag width
const ZIGZAG_FREQUENCY = 6.0 // oscillations along the path

let pumpkinEntity: Entity | null = null
let initialPumpkinPos: Vector3 | null = null
let throwState: ThrowState = { phase: 'idle' }
let pinEntities: Entity[] = []
let throwCount = 0
let pinsResetTimer: number | null = null
let pinsCenterZ = 10.7 // default, will be calculated
let firstHitPin: Entity | null = null
let firstHitPinDisappearTimer: number | null = null
let pumpkinHideTimer: number | null = null

type PinInitial = { position: Vector3; rotation: { x: number; y: number; z: number; w: number } }
const pinInitialByEntity: Map<Entity, PinInitial> = new Map()

function findEntities() {
  // Find pumpkin by name
  for (const [entity] of engine.getEntitiesWith(Name, GltfContainer, Transform)) {
    const nm = Name.get(entity)
    if (!nm?.value) continue
    if (nm.value.trim().toLowerCase().startsWith('pumpkin')) {
      pumpkinEntity = entity
      const t = Transform.get(entity)
      initialPumpkinPos = Vector3.create(t.position.x, t.position.y, t.position.z)
    }
  }

  // Collect pins by name and calculate center Z
  pinEntities = []
  let sumZ = 0
  for (const [entity] of engine.getEntitiesWith(Name, Transform)) {
    const nm = Name.get(entity)
    if (!nm?.value) continue
    if (nm.value.trim().toLowerCase() === 'pin') {
      pinEntities.push(entity)
      const t = Transform.get(entity)
      pinInitialByEntity.set(entity, {
        position: Vector3.create(t.position.x, t.position.y, t.position.z),
        rotation: { x: t.rotation.x, y: t.rotation.y, z: t.rotation.z, w: t.rotation.w }
      })
      sumZ += t.position.z
    }
  }
  if (pinEntities.length > 0) {
    pinsCenterZ = sumZ / pinEntities.length
  }
}

function hidePin(pin: Entity) {
  VisibilityComponent.createOrReplace(pin, { visible: false })
  const index = pinEntities.indexOf(pin)
  if (index > -1) pinEntities.splice(index, 1)
}

function restorePinsToInitial() {
  firstHitPin = null
  firstHitPinDisappearTimer = null
  pinEntities = []
  let sumZ = 0
  for (const [entity] of engine.getEntitiesWith(Name, Transform)) {
    const nm = Name.get(entity)
    if (!nm?.value) continue
    if (nm.value.trim().toLowerCase() === 'pin') {
      const t = Transform.get(entity)
      const mt = Transform.getMutable(entity)
      mt.position.x = t.position.x
      mt.position.y = t.position.y
      mt.position.z = t.position.z
      mt.rotation = { x: t.rotation.x, y: t.rotation.y, z: t.rotation.z, w: t.rotation.w }
      VisibilityComponent.createOrReplace(entity, { visible: true })
      pinEntities.push(entity)
      sumZ += t.position.z
    }
  }
  if (pinEntities.length > 0) pinsCenterZ = sumZ / pinEntities.length
}

function beginThrow() {
  if (!pumpkinEntity || !initialPumpkinPos) return
  const t = Transform.get(pumpkinEntity)
  
  const isSecondThrow = (throwCount % 2) === 1 // second, fourth, ... throws
  const isThirdThrow = throwCount === 2 // third throw
  
  let endX: number
  let distanceX: number
  let speed: number
  let targetPin: Vector3 | undefined
  
  if (isThirdThrow) {
    // Third throw: target a visible pin and move directly to it
    const visiblePins = pinEntities.filter(pin => {
      const vis = VisibilityComponent.getOrNull(pin)
      return !vis || vis.visible
    })
    if (visiblePins.length > 0) {
      // Target the first visible pin
      const targetPinEntity = visiblePins[0]
      const pinTransform = Transform.get(targetPinEntity)
      targetPin = Vector3.create(pinTransform.position.x, pinTransform.position.y, pinTransform.position.z)
      // Calculate distance to target pin
      const start = Vector3.create(t.position.x, t.position.y, t.position.z)
      const dx = targetPin.x - start.x
      const dy = targetPin.y - start.y
      const dz = targetPin.z - start.z
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
      distanceX = dist
      endX = targetPin.x
      speed = THIRD_THROW_SPEED
    } else {
      // Fallback if no visible pins
      endX = Math.max(t.position.x, 14.2)
      distanceX = Math.max(0.01, endX - t.position.x)
      speed = THROW_SPEED
    }
  } else {
    // First and second throws: move along +X toward pins area
    endX = Math.max(t.position.x, 14.2)
    distanceX = Math.max(0.01, endX - t.position.x)
    speed = isSecondThrow ? SECOND_THROW_SPEED : THROW_SPEED
  }
  
  const duration = distanceX / speed
  // curveSide: negative curves left, positive curves right
  const curveSide = -1
  const forceAll = isSecondThrow
  throwState = {
    phase: 'forward',
    start: Vector3.create(t.position.x, t.position.y, t.position.z),
    endX,
    duration,
    elapsed: 0,
    curveSide,
    forceAll,
    centerZ: pinsCenterZ,
    targetPin
  }
}

function resetPinsIfHit(pumpkinPos: Vector3): boolean {
  let anyHit = false
  // Simple collision: if pumpkin is close to a pin, knock it down by moving it slightly
  for (const pin of pinEntities) {
    const pt = Transform.get(pin)
    const dx = pt.position.x - pumpkinPos.x
    const dz = pt.position.z - pumpkinPos.z
    const distSq = dx * dx + dz * dz
    if (distSq <= HIT_RADIUS * HIT_RADIUS) {
      const mt = Transform.getMutable(pin)
      mt.position.y = Math.max(0, mt.position.y - 0.05)
      mt.rotation = {
        x: 0.15,
        y: mt.rotation.y,
        z: 0.05,
        w: mt.rotation.w
      }
      // Track first pin hit during first throw
      if (!anyHit && throwCount % 2 === 0 && firstHitPin === null) {
        firstHitPin = pin
      }
      anyHit = true
    }
  }
  return anyHit
}

function easeInOutCubic(u: number): number {
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2
}

engine.addSystem((dt) => {
  if (!pumpkinEntity || !initialPumpkinPos) return
  const t = Transform.getMutable(pumpkinEntity)

  // Handle delayed pins reset timer
  if (pinsResetTimer !== null) {
    pinsResetTimer -= dt
    if (pinsResetTimer <= 0) {
      restorePinsToInitial()
      pinsResetTimer = null
    }
  }

  // Handle pumpkin temporary hide timer
  if (pumpkinHideTimer !== null) {
    pumpkinHideTimer -= dt
    if (pumpkinHideTimer <= 0) {
      if (pumpkinEntity) {
        VisibilityComponent.createOrReplace(pumpkinEntity, { visible: true })
      }
      restorePinsToInitial()
      pumpkinHideTimer = null
    }
  }

  // Handle first pin disappearance timer
  if (firstHitPinDisappearTimer !== null) {
    firstHitPinDisappearTimer -= dt
    if (firstHitPinDisappearTimer <= 0 && firstHitPin !== null) {
      hidePin(firstHitPin)
      firstHitPin = null
      firstHitPinDisappearTimer = null
    }
  }

  if (throwState.phase === 'forward') {
    throwState.elapsed += dt
    const u = Math.min(1, throwState.elapsed / throwState.duration)
    
    let x: number
    let y: number
    let z: number
    
    if (throwState.targetPin) {
      // Third throw: move directly to target pin in a straight line
      x = throwState.start.x + (throwState.targetPin.x - throwState.start.x) * u
      y = throwState.start.y + (throwState.targetPin.y - throwState.start.y) * u
      z = throwState.start.z + (throwState.targetPin.z - throwState.start.z) * u
    } else if (throwState.forceAll) {
      // Second throw: zigzag pattern that converges to center
      x = throwState.start.x + (throwState.endX - throwState.start.x) * u
      const zigzagPhase = u * ZIGZAG_FREQUENCY * Math.PI
      const zigzagAmplitude = ZIGZAG_AMPLITUDE * (1 - u) // amplitude decreases toward end
      const zigzagOffset = Math.sin(zigzagPhase) * zigzagAmplitude
      // Converge to center Z by the end
      const startZ = throwState.start.z
      const targetZ = throwState.centerZ
      z = startZ + (targetZ - startZ) * u + zigzagOffset
      y = throwState.start.y + ARC_HEIGHT * 4 * u * (1 - u)
    } else {
      // First throw: normal curve
      x = throwState.start.x + (throwState.endX - throwState.start.x) * u
      z = throwState.start.z + throwState.curveSide * CURVE_STRENGTH * easeInOutCubic(u)
      y = throwState.start.y + ARC_HEIGHT * 4 * u * (1 - u)
    }
    
    t.position.x = x
    t.position.y = y
    t.position.z = z
    
    // Ensure final position is at center Z for second throw
    if (u >= 1 && throwState.forceAll && !throwState.targetPin) {
      t.position.z = throwState.centerZ
    }
    
    const hit = resetPinsIfHit(Vector3.create(x, y, z))
    if (hit || u >= 1) {
      // Teleport back to initial position immediately
      t.position.x = initialPumpkinPos.x
      t.position.y = initialPumpkinPos.y
      t.position.z = initialPumpkinPos.z
      throwState = { phase: 'idle' }
      throwCount += 1
      
      // After first throw, if a pin was hit, schedule it to disappear after 1 second
      if (throwCount === 1 && firstHitPin !== null) {
        firstHitPinDisappearTimer = 1.0
      }
      
      // After the second throw completes: hide ALL pins
      if (throwCount === 2) {
        for (const pin of pinEntities) {
          VisibilityComponent.createOrReplace(pin, { visible: false })
        }
      }
    }
  }
})

export function main() {
  findEntities()

  if (pumpkinEntity) {
    pointerEventsSystem.onPointerDown(
      {
        entity: pumpkinEntity
      },
      () => {
        if (throwState.phase === 'idle' && pumpkinHideTimer === null) beginThrow()
      }
    )
  }
}