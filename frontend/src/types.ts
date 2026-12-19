export type VehicleMode =
  | "bus"
  | "minibus"
  | "keke"
  | "shared_cab"
  | "okada"
  | "intercity_sienna";

export type TripCondition =
  | "normal"
  | "rain"
  | "traffic_gridlock"
  | "fuel_surge"
  | "late_night";

export type TimeBucket =
  | "early_morning"
  | "morning_peak"
  | "midday"
  | "evening_peak"
  | "late_night";

export interface VehicleModeMeta {
  readonly slug: VehicleMode;
  readonly label: string;
  readonly typical_min_fare: number;
  readonly typical_max_fare: number;
  readonly supports_flag_stops: boolean;
}

export interface StopZoneItem {
  readonly slug: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly zone_name: string;
  readonly boarding_hint: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly pack_id?: string;
}

export interface CorridorItem {
  readonly slug: string;
  readonly origin_slug: string;
  readonly destination_slug: string;
  readonly intermediate_stop_slugs?: readonly string[];
  readonly callout_label: string;
  readonly vehicle_modes: readonly VehicleMode[];
  readonly coordinates: readonly (readonly [number, number])[];
  readonly off_peak_fare_min: number;
  readonly off_peak_fare_max: number;
  readonly peak_fare_min: number;
  readonly peak_fare_max: number;
  readonly headway_minutes: number;
  readonly estimated_minutes: number;
  readonly verification_status?: string;
  readonly has_pending_trace?: boolean;
  readonly confidence_score?: number;
}

export interface CompiledCityPack {
  readonly pack_id: string;
  readonly version: string;
  readonly display_name: string;
  readonly currency_code: string;
  readonly currency_symbol: string;
  readonly timezone: string;
  readonly stops: readonly StopZoneItem[];
  readonly corridors: readonly CorridorItem[];
  readonly etag?: string;
}

export interface RouteLegOption {
  readonly legKind: "transit" | "walk_transfer";
  readonly originName: string;
  readonly destinationName: string;
  readonly originSlug: string;
  readonly destinationSlug: string;
  readonly corridorSlug: string | null;
  readonly isInferred?: boolean;
  readonly roadWaypoints?: readonly (readonly [number, number])[];
  readonly hasRoadPreview?: boolean;
  readonly roadSection?: readonly (readonly [number, number])[];
  readonly calloutLabel: string;
  readonly vehicleModes: readonly string[];
  readonly fareMin: number;
  readonly fareMax: number;
  readonly estimatedMinutes: number;
  readonly boardingHint: string;
  readonly coordinates: readonly (readonly [number, number])[];
}

export interface ItineraryResult {
  readonly strategyLabel: string;
  readonly totalFareMin: number;
  readonly totalFareMax: number;
  readonly totalMinutes: number;
  readonly transferCount: number;
  readonly legs: readonly RouteLegOption[];
  readonly hasUnpricedLegs?: boolean;
}

export interface FareSummaryView {
  readonly currency_code: string;
  readonly sample_count: number;
  readonly rejected_outlier_count: number;
  readonly min_fare: number;
  readonly p25_fare: number;
  readonly median_fare: number;
  readonly p75_fare: number;
  readonly max_fare: number;
  readonly confidence_score: number;
  readonly dominant_conditions: readonly string[];
  readonly mode_medians: Record<string, number>;
  readonly landmark_tips: readonly string[];
}

export interface LiveQuestionState {
  readonly question_id: string;
  readonly asker_device_id?: string;
  readonly pack_id: string;
  readonly origin_label: string;
  readonly destination_label: string;
  readonly status: string;
  readonly dispatched_count: number;
  readonly received_response_count: number;
  readonly expires_at: string;
  readonly cached_summary?: FareSummaryView;
  readonly analysis: FareSummaryView | null;
}

export interface PendingSurveyItem {
  readonly dispatch_id: string;
  readonly survey_kind: string;
  readonly origin_label: string;
  readonly destination_label: string;
  readonly currency_code: string;
  readonly expires_at: string;
}

export interface RecordedGpsPoint {
  readonly latitude: number;
  readonly longitude: number;
  readonly recorded_at: string;
  readonly accuracy_meters: number;
  readonly speed_mps: number | null;
}

export interface UserPreferences {

  readonly commuteZoneSlugs: readonly string[];
  readonly weeklySurveyCap: number;
  readonly quietHoursStart: string;
  readonly quietHoursEnd: string;
  readonly isSurveysPaused: boolean;
  readonly isMotionPulsePaused: boolean;
  readonly isPushEnabled: boolean;
}

export interface ToastNotice {
  readonly id: string;
  readonly message: string;
}
