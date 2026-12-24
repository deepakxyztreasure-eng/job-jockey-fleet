import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { supabase } from '../api/supabase';
import { enqueueAction } from './offlineQueue';

export const LOCATION_TASK_NAME = 'jodha-background-location-task';
const STORAGE_DRIVER_KEY = '@jodha_tracking_driver_id';
const STORAGE_JOB_KEY = '@jodha_tracking_job_id';

let activeDriverId: string | null = null;
let activeJobId: string | null = null;
let lastFixSentMs = 0;
let latestCompassHeading: number | null = null;

// Adaptive interval threshold values
const MOVING_INTERVAL_MS = 10000; // 10 seconds
const HEARTBEAT_INTERVAL_MS = 15000; // 15 seconds foreground heartbeat on active job
const MIN_FIX_GAP_MS = 6000; // Dedupe gap between fg/bg watchers

async function resolveTrackingContext(): Promise<{ driverId: string | null; jobId: string | null }> {
  if (!activeDriverId) {
    try {
      activeDriverId = await AsyncStorage.getItem(STORAGE_DRIVER_KEY);
    } catch {}
  }
  if (!activeJobId) {
    try {
      activeJobId = await AsyncStorage.getItem(STORAGE_JOB_KEY);
    } catch {}
  }
  return { driverId: activeDriverId, jobId: activeJobId };
}

function buildLocationPoint(driverId: string, jobId: string | null, loc: Location.LocationObject) {
  const speedKmh = loc.coords.speed ? Math.max(0, loc.coords.speed * 3.6) : 0;
  const gpsHeading =
    loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null;
  return {
    driver_id: driverId,
    latitude: loc.coords.latitude,
    longitude: loc.coords.longitude,
    heading: gpsHeading ?? latestCompassHeading,
    speed: speedKmh,
    accuracy: loc.coords.accuracy || null,
    is_moving: speedKmh > 10,
    current_job_id: jobId,
    recorded_at: new Date(loc.timestamp).toISOString(),
  };
}

/**
 * Configure background location task callback
 */
TaskManager.defineTask(LOCATION_TASK_NAME, async ({ data, error }: any) => {
  if (error) {
    console.error('[LocationTask] Background location error:', error);
    return;
  }
  const { driverId, jobId } = await resolveTrackingContext();
  if (!data || !driverId) return;

  const { locations } = data;
  if (!locations || locations.length === 0) return;

  const loc = locations[locations.length - 1]; // Latest fix
  const locationPoint = buildLocationPoint(driverId, jobId, loc);
  await saveLocationFix(locationPoint);
});

async function saveLocationFix(point: any, force = false) {
  const now = Date.now();
  if (!force && now - lastFixSentMs < MIN_FIX_GAP_MS) {
    return;
  }
  lastFixSentMs = now;

  try {
    const { error: insertError } = await supabase.from('driver_locations').insert(point);
    if (insertError) {
      const basePoint = {
        driver_id: point.driver_id,
        latitude: point.latitude,
        longitude: point.longitude,
        recorded_at: point.recorded_at,
      };
      const { error: baseErr } = await supabase.from('driver_locations').insert(basePoint);
      if (baseErr) {
        await enqueueAction('gps_batch', { locations: [point] });
      }
    }
  } catch {
    await enqueueAction('gps_batch', { locations: [point] });
  }
}

let foregroundSubscription: Location.LocationSubscription | null = null;
let headingSubscription: Location.LocationSubscription | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let trackingStartupPromise: Promise<boolean> | null = null;

export async function requestLocationPermissions(): Promise<boolean> {
  try {
    const { status: fgStatus } = await Location.requestForegroundPermissionsAsync();
    return fgStatus === 'granted';
  } catch {
    return false;
  }
}

export async function startAdaptiveTracking(driverId: string, jobId?: string | null): Promise<boolean> {
  if (trackingStartupPromise) {
    return trackingStartupPromise;
  }
  trackingStartupPromise = startAdaptiveTrackingInternal(driverId, jobId).finally(() => {
    trackingStartupPromise = null;
  });
  return trackingStartupPromise;
}

async function startAdaptiveTrackingInternal(driverId: string, jobId?: string | null): Promise<boolean> {
  activeDriverId = driverId;
  activeJobId = jobId || null;

  AsyncStorage.setItem(STORAGE_DRIVER_KEY, driverId).catch(() => {});
  if (jobId) {
    AsyncStorage.setItem(STORAGE_JOB_KEY, jobId).catch(() => {});
  } else {
    AsyncStorage.removeItem(STORAGE_JOB_KEY).catch(() => {});
  }

  try {
    const hasPerm = await requestLocationPermissions();
    if (!hasPerm) {
      console.warn('[LocationService] Foreground location permission not granted');
      return false;
    }

    // Send immediate initial high-accuracy fix so driver live location X appears on map right away
    Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High })
      .then((loc) => {
        if (loc && activeDriverId) {
          return saveLocationFix(buildLocationPoint(activeDriverId, activeJobId, loc), true);
        }
      })
      .catch(() => {});

    // Start background location if available in standalone builds
    let bgGranted = false;
    try {
      const { status: bgStatus } = await Location.requestBackgroundPermissionsAsync();
      bgGranted = bgStatus === 'granted';
    } catch {
      bgGranted = false;
    }

    if (bgGranted) {
      try {
        const isRunning = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => false);
        if (isRunning) {
          await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => {});
        }

        await Location.startLocationUpdatesAsync(LOCATION_TASK_NAME, {
          accuracy: Location.Accuracy.High,
          timeInterval: MOVING_INTERVAL_MS,
          distanceInterval: 5, // meters
          deferredUpdatesInterval: MOVING_INTERVAL_MS,
          deferredUpdatesDistance: 5,
          showsBackgroundLocationIndicator: true,
          foregroundService: {
            notificationTitle: 'Jodha Fleet Tracking',
            notificationBody: 'Active delivery route & safety compliance tracking',
            notificationColor: '#0f172a',
          },
        });
        console.log('[LocationService] Adaptive background tracking started for driver:', driverId);
      } catch (bgErr) {
        console.warn('[LocationService] Background task unavailable, using foreground watcher:', bgErr);
      }
    }

    // Watch device compass heading for accurate rotation at low/zero speed
    if (headingSubscription) {
      headingSubscription.remove();
      headingSubscription = null;
    }
    Location.watchHeadingAsync((headingObj) => {
      const h = headingObj.trueHeading >= 0 ? headingObj.trueHeading : headingObj.magHeading;
      if (typeof h === 'number' && !isNaN(h)) {
        latestCompassHeading = Math.round(h);
      }
    })
      .then((sub) => {
        headingSubscription = sub;
      })
      .catch(() => {});

    // Always run foreground watcher while app is open for smooth live movement
    if (foregroundSubscription) {
      foregroundSubscription.remove();
      foregroundSubscription = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    foregroundSubscription = await Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.High,
        timeInterval: MOVING_INTERVAL_MS,
        distanceInterval: 5,
      },
      async (loc) => {
        if (!activeDriverId) return;
        await saveLocationFix(buildLocationPoint(activeDriverId, activeJobId, loc));
      }
    );

    // Foreground heartbeat while on an active job so live timestamp stays fresh even when stationary
    heartbeatTimer = setInterval(async () => {
      if (!activeDriverId || !activeJobId) return;
      try {
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        if (loc && activeDriverId) {
          await saveLocationFix(buildLocationPoint(activeDriverId, activeJobId, loc));
        }
      } catch {}
    }, HEARTBEAT_INTERVAL_MS);

    console.log('[LocationService] Adaptive foreground tracking active for driver:', driverId);
    return true;
  } catch (err) {
    console.warn('[LocationService] Tracking startup notice:', err);
    return false;
  }
}

export async function updateActiveTrackingJob(jobId: string | null): Promise<void> {
  activeJobId = jobId;
  if (jobId) {
    AsyncStorage.setItem(STORAGE_JOB_KEY, jobId).catch(() => {});
  } else {
    AsyncStorage.removeItem(STORAGE_JOB_KEY).catch(() => {});
  }
}

export async function stopTracking(): Promise<void> {
  activeDriverId = null;
  activeJobId = null;
  AsyncStorage.multiRemove([STORAGE_DRIVER_KEY, STORAGE_JOB_KEY]).catch(() => {});

  if (foregroundSubscription) {
    foregroundSubscription.remove();
    foregroundSubscription = null;
  }
  if (headingSubscription) {
    headingSubscription.remove();
    headingSubscription = null;
  }
  latestCompassHeading = null;
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  try {
    const isRunning = await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => false);
    if (isRunning) {
      await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME).catch(() => {});
    }
  } catch {}
  console.log('[LocationService] Tracking stopped.');
}
