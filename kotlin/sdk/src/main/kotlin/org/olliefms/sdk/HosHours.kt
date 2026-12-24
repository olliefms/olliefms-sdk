package org.olliefms.sdk

import org.olliefms.sdk.models.HosHoursCreate
import org.olliefms.sdk.models.HosHoursReady

/**
 * These hours as an entry to send. `client.hos.available()` offers them for a
 * time the truck was parked, for when the driver was off duty then or was not:
 *
 * ```
 * client.hos.hours.create(parked.ifOffDuty.toEntry(item.driver.id))
 * ```
 */
public fun HosHoursReady.toEntry(driverId: String): HosHoursCreate = HosHoursCreate(
    driverId = driverId,
    asOf = asOf,
    status = status,
    driveMinutes = driveMinutes,
    windowMinutes = windowMinutes,
    cycleMinutes = cycleMinutes,
    breakMinutes = Opt.Value(breakMinutes),
    restingSince = Opt.Value(restingSince),
    recapMinutes = recapMinutes,
)
