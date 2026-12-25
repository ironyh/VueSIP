/**
 * useSipClient - Vue composable for SIP client management
 *
 * Provides a Vue composable interface for managing SIP client connections,
 * registration, and configuration with reactive state management.
 *
 * @module composables/useSipClient
 */

import {
  ref,
  shallowRef,
  computed,
  onScopeDispose,
  readonly,
  nextTick,
  watch,
  getCurrentScope,
  type Ref,
  type ComputedRef,
} from 'vue'
import { SipClient } from '@/core/SipClient'
import { EventBus } from '@/core/EventBus'
import { SipEventNames } from '@/types/event-names'
import { configStore } from '@/stores/configStore'
import { registrationStore } from '@/stores/registrationStore'
import type { SipClientConfig, ValidationResult } from '@/types/config.types'
import { ConnectionState, RegistrationState } from '@/types/sip.types'
import { createLogger } from '@/utils/logger'
import { getE2EEmit, getEventBridge, setListenersReady } from '@/testing/e2eHarness'

const logger = createLogger('useSipClient')

// Track instances using this EventBus to warn about potential conflicts
const eventBusInstanceCounts = new WeakMap<EventBus, number>()

/**
 * Typed event payloads for SIP events
 * Provides compile-time type safety for event data
 */
interface SipEventPayloads {
  'sip:connected': void
  'sip:disconnected': { error?: string }
  'sip:registered': { uri: string; expires?: number }
  'sip:unregistered': void
  'sip:registration_failed': { cause: string }
  'sip:registration_expiring': void
}

/**
 * SIP Client composable return type
 */
export interface UseSipClientReturn {
  // ============================================================================
  // Reactive State
  // ============================================================================

  /** Whether client is connected to SIP server */
  isConnected: ComputedRef<boolean>

  /** Whether client is registered with SIP server */
  isRegistered: ComputedRef<boolean>

  /** Current connection state */
  connectionState: ComputedRef<ConnectionState>

  /** Current registration state */
  registrationState: ComputedRef<RegistrationState>

  /** Registered SIP URI */
  registeredUri: ComputedRef<string | null>

  /** Current error message */
  error: Ref<Error | null>

  /** Whether client is connecting */
  isConnecting: ComputedRef<boolean>

  /** Whether client is disconnecting */
  isDisconnecting: Ref<boolean>

  /** Whether client is started */
  isStarted: ComputedRef<boolean>

  /** Active RTCPeerConnection for the current call (null when no call has a peer connection) */
  peerConnection: ComputedRef<RTCPeerConnection | null>

  // ============================================================================
  // Methods
  // ============================================================================

  /**
   * Start the SIP client and connect to server
   * @throws {Error} If configuration is invalid or connection fails
   */
  connect: () => Promise<void>

  /**
   * Disconnect from SIP server and stop the client
   * @throws {Error} If disconnect fails
   */
  disconnect: () => Promise<void>

  /**
   * Update SIP client configuration
   * Requires disconnect and reconnect to take effect
   * @param config - Partial configuration to update
   */
  updateConfig: (config: Partial<SipClientConfig>) => ValidationResult

  /**
   * Reconnect to SIP server
   * Performs disconnect followed by connect
   * @throws {Error} If reconnection fails
   */
  reconnect: () => Promise<void>

  /**
   * Get the underlying SIP client instance
   * @returns SIP client instance or null
   */
  getClient: () => SipClient | null

  /**
   * Get the active RTCPeerConnection for a call
   * @param callId - Optional call ID; returns the first active call's peer connection when omitted
   * @returns Active RTCPeerConnection or null when no call has a peer connection
   */
  getPeerConnection: (callId?: string) => RTCPeerConnection | null

  /**
   * Get the event bus instance
   * @returns Event bus instance
   */
  getEventBus: () => EventBus
}

/**
 * SIP Client Composable
 *
 * Handles connect/disconnect and configuration. For register/unregister/refresh
 * use useSipRegistration(computed(() => getClient())).
 * No automatic registration refresh or expiry tracking. For expiry, retries,
 * and auto-refresh use {@link useSipRegistration} with a client ref from getClient().
 *
 * @example
 * ```ts
 * const { isConnected, connect, disconnect, getClient } = useSipClient(config)
 * await connect()
 * const registration = useSipRegistration(computed(() => getClient()))
 * await registration.register()
 * ```
 *
 * @param initialConfig - Optional initial SIP client configuration
 * @param options - Optional composable options
 * @returns Composable interface with reactive state and methods
 */
export function useSipClient(
  initialConfig?: SipClientConfig,
  options?: {
    /** Shared event bus instance */
    eventBus?: EventBus
    /** Auto-connect on mount */
    autoConnect?: boolean
    /** Auto-cleanup on unmount */
    autoCleanup?: boolean
    /** Reconnect delay in milliseconds (default: 1000) */
    reconnectDelay?: number
    /** Connection timeout in milliseconds (default: 30000) */
    connectionTimeout?: number
    /** Auto-reconnect on registration failure/unexpected disconnect (default: true) */
    autoReconnect?: boolean
    /** Max reconnection attempts (default: 5, 0 = infinite) */
    maxReconnectionAttempts?: number
  }
): UseSipClientReturn {
  // ============================================================================
  // Setup
  // ============================================================================

  const {
    eventBus: _eventBus,
    autoConnect = false,
    autoCleanup = true,
    reconnectDelay = 1000,
    autoReconnect = true,
    maxReconnectionAttempts = 5,
    connectionTimeout = 30000,
  } = options ?? {}

  // --- Auto-reconnect bookkeeping (mirrors useAmi) ---
  // Distinguishes an intended disconnect (logout/unmount) from a transient drop
  // so we only reconnect on the latter. Honors autoReconnect/maxReconnectionAttempts.
  let explicitDisconnect = false
  let reconnectAttempts = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * Schedule an auto-reconnect after an unexpected registration failure or
   * disconnect, honoring the autoReconnect/maxReconnectionAttempts options.
   */
  function scheduleSipReconnect(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (explicitDisconnect || !autoReconnect) return
    if (maxReconnectionAttempts > 0 && reconnectAttempts >= maxReconnectionAttempts) {
      logger.warn('SIP reconnect: max attempts reached, giving up', {
        attempts: reconnectAttempts,
      })
      return
    }
    reconnectAttempts += 1
    logger.info('SIP reconnect scheduled', {
      attempt: reconnectAttempts,
      delayMs: reconnectDelay,
      max: maxReconnectionAttempts,
    })
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null
      try {
        // Call connect() directly (not reconnect()) — reconnect() has its own
        // internal reconnectDelay sleep, which would double the gap. We already
        // waited reconnectDelay in this timer. disconnect() first to clear the
        // old client/listeners, then connect() to establish fresh.
        if (sipClient.value) {
          await disconnect()
          // disconnect() sets explicitDisconnect = true; flip it back since
          // this is an auto-reconnect, not an intentional teardown.
          explicitDisconnect = false
        }
        await connect()
      } catch (err) {
        logger.error('SIP reconnect attempt failed', err)
        // connect() already sets error; reschedule for another attempt.
        scheduleSipReconnect()
      }
    }, reconnectDelay)
  }

  const bridge = getEventBridge()
  // Priority: 1) passed eventBus, 2) E2E EventBridge (getEventBridge()), 3) new instance
  const eventBus: EventBus = (_eventBus as EventBus) ?? bridge ?? new EventBus()

  // Track EventBus instance usage for conflict detection
  const currentCount = eventBusInstanceCounts.get(eventBus) ?? 0
  if (currentCount > 0) {
    logger.warn(
      `Multiple useSipClient instances (${currentCount + 1}) detected using the same EventBus. ` +
        'This may cause duplicate event handlers and state conflicts. ' +
        'Consider using separate EventBus instances or implementing instance-scoped state.'
    )
  }
  eventBusInstanceCounts.set(eventBus, currentCount + 1)

  // ============================================================================
  // Internal State
  // ============================================================================

  // Use shallowRef to prevent Vue from deeply proxying the SipClient instance
  // JsSIP internal objects have non-configurable properties that conflict with Vue's proxy
  const sipClient = shallowRef<SipClient | null>(null)
  const error = ref<Error | null>(null)
  const isDisconnecting = ref(false)

  // ============================================================================
  // Initialize Configuration
  // ============================================================================

  if (initialConfig) {
    const validationResult = configStore.setSipConfig(initialConfig, true)
    if (!validationResult.valid) {
      logger.error('Invalid initial configuration', validationResult.errors)
      error.value = new Error(`Invalid configuration: ${validationResult.errors?.join(', ')}`)
    }
  }

  // ============================================================================
  // Reactive State (Computed)
  // ============================================================================

  // Track connection state reactively via refs that update on events
  // This ensures Vue reactivity works even when SipClient's internal state changes
  const _connectionState = ref<ConnectionState>(ConnectionState.Disconnected)
  const _isConnected = ref(false)
  // Use shallowRef so Vue does not proxy the native RTCPeerConnection object
  const _peerConnection = shallowRef<RTCPeerConnection | null>(null)

  function syncPeerConnection(): RTCPeerConnection | null {
    const pc = sipClient.value?.getPeerConnection?.() ?? null
    if (_peerConnection.value !== pc) {
      _peerConnection.value = pc
    }
    return pc
  }

  /**
   * Connection state - uses reactive refs updated via events for Vue reactivity
   * Falls back to SipClient if reactive state not yet initialized
   * Updated reactively via event listeners and watchers
   */
  const connectionState = computed(() => {
    // Use reactive ref which is updated by events and watchers
    // The watcher syncs from SipClient, so this should always be up-to-date
    return _connectionState.value
  })

  const isConnected = computed(() => {
    // Use reactive ref which is updated by events and watchers
    // The watcher syncs from SipClient, so this should always be up-to-date
    return _isConnected.value
  })

  const isRegistered = computed(() => {
    // Use registrationStore for reactive updates (sipClient getter doesn't trigger reactivity)
    return registrationStore.isRegistered
  })

  const registrationState = computed(() => {
    return sipClient.value?.registrationState ?? RegistrationState.Unregistered
  })

  const registeredUri = computed(() => {
    return registrationStore.registeredUri
  })

  const isConnecting = computed(() => {
    return connectionState.value === 'connecting'
  })

  const isStarted = computed(() => {
    return sipClient.value !== null
  })

  const peerConnection = computed(() => {
    return _peerConnection.value
  })

  // ============================================================================
  // Event Handlers
  // ============================================================================

  /**
   * Setup event listeners for SIP client events
   * @returns Cleanup function to remove all listeners
   */
  function setupEventListeners(): () => void {
    // Store event name + ID pairs for robust cleanup
    const listeners: Array<{ event: string; id: string }> = []

    // Connection events
    listeners.push({
      event: SipEventNames.Connected,
      id: eventBus.on(SipEventNames.Connected, () => {
        logger.debug('SIP client connected')
        error.value = null
        _connectionState.value = ConnectionState.Connected
        _isConnected.value = true
      }),
    })

    listeners.push({
      event: SipEventNames.Disconnected,
      id: eventBus.on(SipEventNames.Disconnected, (data: unknown) => {
        logger.debug('SIP client disconnected', data)
        const payload = data as SipEventPayloads['sip:disconnected'] | undefined
        if (payload?.error) {
          error.value = new Error(payload.error)
        }
        // Update reactive state
        _connectionState.value = ConnectionState.Disconnected
        _isConnected.value = false
        _peerConnection.value = null
      }),
    })

    // Call / PeerConnection lifecycle events
    listeners.push({
      event: 'call:peerconnection',
      id: eventBus.on(
        'call:peerconnection' as keyof import('@/types/events.types').EventMap,
        (data: unknown) => {
          const payload = data as { peerConnection?: RTCPeerConnection | null } | undefined
          if (payload?.peerConnection) {
            _peerConnection.value = payload.peerConnection
          } else {
            syncPeerConnection()
          }
        }
      ),
    })

    for (const callEvent of [
      SipEventNames.NewSession,
      SipEventNames.CallEnded,
      SipEventNames.CallFailed,
    ]) {
      listeners.push({
        event: callEvent,
        id: eventBus.on(callEvent as keyof import('@/types/events.types').EventMap, () => {
          syncPeerConnection()
        }),
      })
    }

    // Registration events
    listeners.push({
      event: SipEventNames.Registered,
      id: eventBus.on(SipEventNames.Registered, (data: unknown) => {
        logger.info('SIP registered', data)
        const payload = data as SipEventPayloads['sip:registered']
        if (payload?.uri) {
          registrationStore.setRegistered(payload.uri, payload.expires)
        }
        // Successful registration resets the auto-reconnect attempt counter.
        // (Not in connect() — see comment there.)
        reconnectAttempts = 0

        const emitE2E = getE2EEmit()
        if (emitE2E) {
          emitE2E('registration:registered')
        }
      }),
    })

    listeners.push({
      event: SipEventNames.Unregistered,
      id: eventBus.on(SipEventNames.Unregistered, () => {
        logger.info('SIP unregistered')
        registrationStore.setUnregistered()
        // An unexpected unregistration (not from our own disconnect, and not
        // from an explicit unregister() call via useSipRegistration) should
        // trigger an auto-reconnect so a transient network/WSS hiccup doesn't
        // leave the agent stranded. We distinguish the intentional cases:
        //  - explicitDisconnect: set by our disconnect(); a full teardown.
        //  - registrationStore.state === Unregistering: set by
        //    useSipRegistration.unregister() before this event fires; an
        //    intentional de-registration (e.g. account switch). Reconnecting
        //    here would fight the caller's intent and could loop.
        const isIntentionalUnregister =
          explicitDisconnect || registrationStore.state === RegistrationState.Unregistering
        if (!isIntentionalUnregister) {
          scheduleSipReconnect()
        }
      }),
    })

    listeners.push({
      event: SipEventNames.RegistrationFailed,
      id: eventBus.on(SipEventNames.RegistrationFailed, (data: unknown) => {
        logger.error('SIP registration failed', data)
        const payload = data as SipEventPayloads['sip:registration_failed'] | undefined
        const errorMsg = payload?.cause ?? 'Registration failed'
        registrationStore.setRegistrationFailed(errorMsg)
        error.value = new Error(errorMsg)
        // Auto-reconnect on registration failure (WSS proxy 502/503, transient
        // network issue). Without this the agent is permanently unregistered.
        scheduleSipReconnect()
      }),
    })

    listeners.push({
      event: SipEventNames.RegistrationExpiring,
      id: eventBus.on(SipEventNames.RegistrationExpiring, () => {
        logger.debug('SIP registration expiring, auto-refresh')
        // Auto-refresh will be handled by the SIP client
      }),
    })

    // Signal to E2E tests that all event listeners are registered (avoids race with MockWebSocket)
    setListenersReady()

    // Return cleanup function
    return () => {
      logger.debug(`Cleaning up ${listeners.length} event listeners`)
      listeners.forEach(({ event, id }) => {
        eventBus.off(event, id)
      })

      // Decrement instance count for this EventBus
      const count = eventBusInstanceCounts.get(eventBus) ?? 1
      if (count <= 1) {
        eventBusInstanceCounts.delete(eventBus)
      } else {
        eventBusInstanceCounts.set(eventBus, count - 1)
      }
    }
  }

  // Setup event listeners immediately and store cleanup function
  const cleanupEventListeners = setupEventListeners()

  // Watch SipClient state and sync to reactive refs as fallback
  // This ensures reactivity even if events don't fire immediately
  watch(
    () => sipClient.value?.connectionState,
    (newState) => {
      if (newState !== undefined) {
        _connectionState.value = newState
      }
    },
    { immediate: true }
  )

  watch(
    () => sipClient.value?.isConnected,
    (newIsConnected) => {
      if (newIsConnected !== undefined) {
        _isConnected.value = newIsConnected
      }
    },
    { immediate: true }
  )

  // ============================================================================
  // Methods
  // ============================================================================

  /**
   * Connect to SIP server
   */
  async function connect(): Promise<void> {
    try {
      error.value = null
      // A fresh connect (manual or auto-reconnect) clears the intentional-
      // disconnect flag and any pending timer so future drops auto-reconnect.
      // NOTE: reconnectAttempts is reset only on successful registration (in
      // the Registered listener), NOT here — otherwise the auto-reconnect path
      // (reconnect → connect) would zero the counter on every attempt and
      // maxReconnectionAttempts would never be enforced.
      explicitDisconnect = false
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }

      // Validate configuration
      const config = configStore.sipConfig
      if (!config) {
        throw new Error('No SIP configuration set. Call updateConfig() first.')
      }

      // Create SIP client if not exists
      if (!sipClient.value) {
        logger.info('Creating SIP client')
        // Extract raw config object from Vue reactivity system
        const plainConfig = JSON.parse(JSON.stringify(config)) as SipClientConfig
        logger.debug('Creating SIP client with config', {
          uri: plainConfig.uri,
          sipUri: plainConfig.sipUri,
        })
        sipClient.value = new SipClient(plainConfig, eventBus)
      }

      // Start the client with timeout
      logger.info('Starting SIP client')

      const connectPromise = sipClient.value.start()
      let timeoutId: ReturnType<typeof setTimeout> | null = null
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`Connection timeout after ${connectionTimeout}ms`)),
          connectionTimeout
        )
      })

      await Promise.race([connectPromise, timeoutPromise])

      // Clear the timeout if connect resolved first to avoid stray timers
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = null
      }

      // Sync state from client (in case events don't fire immediately)
      if (sipClient.value) {
        _connectionState.value = sipClient.value.connectionState
        _isConnected.value = sipClient.value.isConnected
      }

      logger.info('SIP client connected successfully')
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Connection failed'
      logger.error('Failed to connect', err)
      error.value = err instanceof Error ? err : new Error(errorMsg)
      throw err
    }
  }

  /**
   * Disconnect from SIP server
   */
  async function disconnect(): Promise<void> {
    try {
      // Mark as intentional so the registration/unregistered listeners don't
      // schedule an auto-reconnect after a user-initiated logout.
      explicitDisconnect = true
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      if (!sipClient.value) {
        logger.warn('No SIP client to disconnect')
        return
      }

      error.value = null
      isDisconnecting.value = true

      logger.info('Disconnecting SIP client')
      await sipClient.value.stop()

      // Properly destroy client to clean up all resources
      sipClient.value.destroy()
      sipClient.value = null
      registrationStore.setUnregistered()

      // Reset reactive state
      _connectionState.value = ConnectionState.Disconnected
      _isConnected.value = false
      _peerConnection.value = null

      logger.info('SIP client disconnected successfully')
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Disconnect failed'
      logger.error('Failed to disconnect', err)
      error.value = err instanceof Error ? err : new Error(errorMsg)

      // Still attempt cleanup even if stop() failed
      try {
        if (sipClient.value) {
          sipClient.value.destroy()
          sipClient.value = null
        }
      } catch (cleanupErr) {
        logger.error('Cleanup failed during error handling', cleanupErr)
      }

      throw err
    } finally {
      isDisconnecting.value = false
    }
  }

  /**
   * Update SIP client configuration
   */
  function updateConfig(config: Partial<SipClientConfig>): ValidationResult {
    try {
      logger.info('Updating SIP client configuration')

      const hasExistingConfig = configStore.hasSipConfig
      let validationResult: ValidationResult
      logger.debug('Updating config', { hasExistingConfig })

      if (hasExistingConfig) {
        validationResult = configStore.updateSipConfig(config, true)
      } else {
        const requiredFields: Array<keyof SipClientConfig> = ['uri', 'sipUri', 'password']
        const missingFields = requiredFields.filter(
          (field) => !(config as Partial<SipClientConfig>)[field]
        )
        if (missingFields.length > 0) {
          const message = `Missing required fields for initial config: ${missingFields.join(', ')}`
          logger.error(message)
          return {
            valid: false,
            errors: [message],
          }
        }

        validationResult = configStore.setSipConfig(config as SipClientConfig, true)
      }

      if (!validationResult.valid) {
        logger.error('Invalid configuration update', validationResult.errors)
        error.value = new Error(`Invalid configuration: ${validationResult.errors?.join(', ')}`)
        return validationResult
      }

      // Update client config if exists
      if (sipClient.value) {
        sipClient.value.updateConfig(config)
        logger.warn('Configuration updated. Reconnect required for changes to take effect.')
      }

      logger.info('Configuration updated successfully')
      return validationResult
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Config update failed'
      logger.error('Failed to update configuration', err)
      error.value = err instanceof Error ? err : new Error(errorMsg)
      return {
        valid: false,
        errors: [errorMsg],
      }
    }
  }

  /**
   * Reconnect to SIP server
   */
  async function reconnect(): Promise<void> {
    try {
      logger.info('Reconnecting to SIP server')
      error.value = null

      // Disconnect if connected
      if (sipClient.value) {
        await disconnect()
      }

      // Wait before reconnecting (configurable delay)
      logger.debug(`Waiting ${reconnectDelay}ms before reconnecting`)
      await new Promise((resolve) => setTimeout(resolve, reconnectDelay))

      // Connect again
      await connect()

      logger.info('Reconnection successful')
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Reconnection failed'
      logger.error('Failed to reconnect', err)
      error.value = err instanceof Error ? err : new Error(errorMsg)
      throw err
    }
  }

  /**
   * Get the underlying SIP client instance
   */
  function getClient(): SipClient | null {
    return sipClient.value
  }

  /**
   * Get the active RTCPeerConnection for a call
   */
  function getPeerConnection(callId?: string): RTCPeerConnection | null {
    if (!sipClient.value) {
      return null
    }
    if (callId !== undefined) {
      return sipClient.value.getPeerConnection?.(callId) ?? null
    }
    const live = sipClient.value.getPeerConnection?.()
    if (live !== undefined) {
      if (_peerConnection.value !== live) {
        _peerConnection.value = live
      }
      return live
    }
    return _peerConnection.value
  }

  /**
   * Get the event bus instance
   */
  function getEventBus(): EventBus {
    return eventBus
  }

  // ============================================================================
  // Lifecycle
  // ============================================================================

  /**
   * Auto-connect if configured
   * Deferred to nextTick to ensure component lifecycle is complete
   */
  if (autoConnect && initialConfig) {
    // Track disposal synchronously during setup. Checking getCurrentScope()
    // inside the nextTick callback does not work: the active scope only exists
    // while setup() runs, so by the time nextTick fires it is always null and
    // auto-connect would silently never run.
    let scopeDisposed = false
    if (getCurrentScope()) {
      onScopeDispose(() => {
        scopeDisposed = true
      })
    }
    nextTick(() => {
      // Guard: don't connect if scope was disposed before nextTick fired
      if (scopeDisposed) {
        logger.debug('Scope disposed before auto-connect could run')
        return
      }
      connect().catch((err) => {
        logger.error('Auto-connect failed', err)
        error.value = err
      })
    })
  }

  /**
   * Cleanup on unmount
   */
  if (autoCleanup) {
    onScopeDispose(() => {
      logger.debug('Scope disposed, cleaning up')

      // Clean up event listeners first (critical for memory leak prevention)
      cleanupEventListeners()

      // Then disconnect client
      if (sipClient.value) {
        disconnect().catch((err) => {
          logger.error('Cleanup disconnect failed', err)
        })
      }
    })
  }

  // ============================================================================
  // Return Interface
  // ============================================================================

  return {
    // Reactive state
    // Note: Computed refs are already readonly by nature, no wrapper needed
    isConnected,
    isRegistered,
    connectionState,
    registrationState,
    registeredUri,
    isConnecting,
    isStarted,
    peerConnection,

    // Refs need readonly wrapper to prevent external mutation
    error: readonly(error),
    isDisconnecting: readonly(isDisconnecting),

    // Methods
    connect,
    disconnect,
    updateConfig,
    reconnect,
    getClient,
    getPeerConnection,
    getEventBus,
  }
}
