/**
 * Durations for samples whose packets came without one. A WebM or Matroska
 * SimpleBlock carries no duration, so packets copied from one into an MP4 had
 * every sample written as lasting nothing: a track with no length, which
 * players refuse. A sample without a duration lasts until the next one in its
 * track starts; the last lasts as long as the one before it.
 */

interface TimedSample {
  timestamp: number
  duration: number
}

/** Gives the track's latest sample, if it has no duration, the time until `nextTimestamp`. */
export function settleDuration(samples: TimedSample[], nextTimestamp: number): void {
  const last = samples[samples.length - 1]
  if (last && !last.duration && nextTimestamp > last.timestamp)
    last.duration = nextTimestamp - last.timestamp
}

/** Gives the track's last sample, if it has no duration, the duration of the one before it. */
export function settleLastDuration(samples: TimedSample[]): void {
  const last = samples[samples.length - 1]
  const before = samples[samples.length - 2]
  if (last && !last.duration && before)
    last.duration = before.duration
}
