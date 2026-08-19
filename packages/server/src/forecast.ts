/**
 * Budget burn-rate forecasting.
 *
 * The simple projection (spend-so-far scaled to the full period) answers
 * "will we overshoot?", but it reacts slowly and says nothing about *when*.
 * This adds an exponentially weighted burn rate over recent complete days,
 * which tracks a step change in traffic far faster than a period average,
 * plus the date the budget runs out at that rate.
 */
import { round6 } from "./pricing.js";

export interface BurnRateInput {
  /** daily spend, oldest first; the current partial day must not be included */
  dailySpend: number[];
  /** smoothing factor in (0, 1]; higher reacts faster (default 0.5) */
  alpha?: number;
}

/**
 * Exponentially weighted mean daily spend. Weights decay geometrically into
 * the past, so a recent doubling shows up immediately instead of being
 * averaged away across the period.
 */
export function ewmaBurnRate({ dailySpend, alpha = 0.5 }: BurnRateInput): number {
  if (dailySpend.length === 0) return 0;
  let acc = dailySpend[0];
  for (let i = 1; i < dailySpend.length; i++) {
    acc = alpha * dailySpend[i] + (1 - alpha) * acc;
  }
  return round6(acc);
}

export interface ForecastInput {
  spendUsd: number;
  limitUsd: number;
  /** EWMA daily burn rate */
  burnRateUsdPerDay: number;
  /** start of the current budget period */
  periodStart: Date;
  /** exclusive end of the current budget period */
  periodEnd: Date;
  now: Date;
}

export interface Forecast {
  burnRateUsdPerDay: number;
  /** spend at period end if the burn rate holds */
  forecastEndOfPeriodUsd: number;
  /** days until the limit is reached at the current burn rate */
  daysToExhaustion: number | null;
  /** ISO date the limit is reached, null when it is not reached this period */
  exhaustionDate: string | null;
  /** true when exhaustion lands inside the current period */
  exhaustsThisPeriod: boolean;
}

/**
 * Project a budget forward at the current burn rate.
 *
 * Returns `daysToExhaustion: 0` when the limit is already spent, and null
 * when a non-positive burn rate means it is never reached.
 */
export function forecastBudget(input: ForecastInput): Forecast {
  const { spendUsd, limitUsd, burnRateUsdPerDay, periodStart, periodEnd, now } = input;
  const msRemaining = Math.max(periodEnd.getTime() - now.getTime(), 0);
  const daysRemaining = msRemaining / 86_400_000;
  const forecastEnd = round6(spendUsd + burnRateUsdPerDay * daysRemaining);

  if (spendUsd >= limitUsd) {
    return {
      burnRateUsdPerDay: round6(burnRateUsdPerDay),
      forecastEndOfPeriodUsd: forecastEnd,
      daysToExhaustion: 0,
      exhaustionDate: now.toISOString(),
      exhaustsThisPeriod: true,
    };
  }
  if (burnRateUsdPerDay <= 0) {
    return {
      burnRateUsdPerDay: round6(burnRateUsdPerDay),
      forecastEndOfPeriodUsd: forecastEnd,
      daysToExhaustion: null,
      exhaustionDate: null,
      exhaustsThisPeriod: false,
    };
  }

  const days = (limitUsd - spendUsd) / burnRateUsdPerDay;
  const date = new Date(now.getTime() + days * 86_400_000);
  const withinPeriod = date.getTime() < periodEnd.getTime();
  // `periodStart` is unused in the arithmetic but documents that the caller
  // has already scoped `spendUsd` to this period.
  void periodStart;
  return {
    burnRateUsdPerDay: round6(burnRateUsdPerDay),
    forecastEndOfPeriodUsd: forecastEnd,
    daysToExhaustion: round6(days),
    exhaustionDate: date.toISOString(),
    exhaustsThisPeriod: withinPeriod,
  };
}
