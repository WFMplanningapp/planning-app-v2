import { ObjectId } from "mongodb"
import { generateCapacity } from "../../../lib/capacityCalculations"
import { connectToDatabase } from "../../../lib/mongodb"
import { authorizeReportingRead } from "../../../lib/reportingAuthentication"
import { toCanonicalCapacity } from "../../../lib/capacity/canonicalCapacityModel"

const normalizeWeekCode = (value) => {
  if (!value || typeof value !== "string") {
    return value
  }

  const match = value.match(
    /^(\d{4})w0*(\d{1,2})$/i
  )

  if (!match) {
    return value
  }

  return `${match[1]}w${Number(match[2])}`
}

const getWeekCode = (week) => {
  if (typeof week === "string") {
    return week
  }

  return week?.code
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"])

    return res.status(405).json({
      message:
        "Method not allowed. Use GET only.",
    })
  }

  try {
    const { db } = await connectToDatabase()

    /*
     * This read-only route supports either:
     * - an authorized Planning App employee session; or
     * - an approved reporting API key.
     */
    const authorization =
      await authorizeReportingRead(db, req)

    if (!authorization.authorized) {
      return res
        .status(authorization.status)
        .json({
          message: authorization.message,
        })
    }

    const {
      id,
      from: requestedFromWeek,
      to: requestedToWeek,
    } = req.query

    if (
      typeof id !== "string" ||
      !ObjectId.isValid(id)
    ) {
      return res.status(400).json({
        message: "Invalid Capacity Plan ID.",
      })
    }

    if (
      requestedFromWeek !== undefined &&
      typeof requestedFromWeek !== "string"
    ) {
      return res.status(400).json({
        message:
          "The from-week parameter is invalid.",
      })
    }

    if (
      requestedToWeek !== undefined &&
      typeof requestedToWeek !== "string"
    ) {
      return res.status(400).json({
        message:
          "The to-week parameter is invalid.",
      })
    }

    const fromWeek = normalizeWeekCode(
      requestedFromWeek || null
    )

    const toWeek = normalizeWeekCode(
      requestedToWeek || null
    )

    const capPlan = await db
      .collection("capPlans")
      .findOne({
        _id: new ObjectId(id),
      })

    if (!capPlan) {
      return res.status(404).json({
        message: "Capacity Plan not found.",
      })
    }

    const allWeeks = await db
      .collection("weeks")
      .find({})
      .sort({ firstDate: 1 })
      .toArray()

    if (allWeeks.length === 0) {
      return res.status(404).json({
        message: "No weeks were found.",
      })
    }

    /*
     * Normalized lookup helper. Kept beside the
     * week collection so every index lookup below
     * uses the exact same comparison.
     */
    const indexOfWeekCode = (code) =>
      allWeeks.findIndex(
        (week) =>
          normalizeWeekCode(week.code) === code
      )

    /*
     * Resolve the plan's own first week.
     *
     * The capPlans collection stores this as
     * `firstWeek`, a plain string such as "2023w1"
     * (lowercase 'w', no zero padding).
     * normalizeWeekCode canonicalises both sides of
     * the comparison, so a direct lookup is enough.
     *
     * IMPORTANT: This is now ONLY a display lower
     * bound. It must never shorten the calculation
     * window, because the pass-through balance
     * depends on every week from the start of the
     * calendar.
     */
    let planStartIndex =
      typeof capPlan.firstWeek === "string"
        ? indexOfWeekCode(
            normalizeWeekCode(capPlan.firstWeek)
          )
        : -1

    /*
     * Safety net: if the plan carries no usable
     * start week, fall back to its earliest recorded
     * entry for the display bound.
     */
    const allEntries = await db
      .collection("capEntries")
      .find({
        capPlan: id,
      })
      .toArray()

    if (planStartIndex === -1) {
      const positions = allEntries
        .map((entry) =>
          indexOfWeekCode(
            normalizeWeekCode(
              getWeekCode(entry.week)
            )
          )
        )
        .filter((index) => index !== -1)

      planStartIndex = positions.length
        ? Math.min(...positions)
        : 0
    }

    /*
     * Resolve the requested window against the full
     * calendar (not against the plan start).
     */
    let fromIndex = fromWeek
      ? indexOfWeekCode(fromWeek)
      : 0

    const toIndex = toWeek
      ? indexOfWeekCode(toWeek)
      : allWeeks.length - 1

    if (fromWeek && fromIndex === -1) {
      return res.status(400).json({
        message: `From-week not found: ${fromWeek}`,
      })
    }

    if (toWeek && toIndex === -1) {
      return res.status(400).json({
        message: `To-week not found: ${toWeek}`,
      })
    }

    if (fromIndex > toIndex) {
      return res.status(400).json({
        message:
          "The from-week must be before or equal to the to-week.",
      })
    }

    /*
     * CALCULATION WINDOW — always the whole calendar
     * from week #1 up to `toIndex`.
     *
     * This is the critical fix: the pass-through
     * (leavers, new hires, carry-forward) must see
     * every preceding week, exactly as the reporting
     * API (multiple.js) does. Starting at the plan
     * start produced a different opening balance and
     * therefore different numbers.
     */
    const calculationWeeks = allWeeks.slice(
      0,
      toIndex + 1
    )

    const calculationWeekCodes = new Set(
      calculationWeeks.map((week) =>
        normalizeWeekCode(week.code)
      )
    )

    const entries = allEntries.filter((entry) =>
      calculationWeekCodes.has(
        normalizeWeekCode(
          getWeekCode(entry.week)
        )
      )
    )

    const generatedResult =
      await generateCapacity(
        capPlan,
        entries,
        calculationWeeks
      )

    const generatedCapacity =
      Array.isArray(generatedResult)
        ? generatedResult
        : []

    /*
     * DISPLAY WINDOW — plan-aware.
     *
     * Capacity must never be returned for weeks
     * before the plan existed, so the returned
     * range starts at the later of the requested
     * `from` and the plan's own start week.
     */
    const displayFromIndex = Math.max(
      fromIndex,
      planStartIndex
    )

    const requestedWeekCodes = new Set(
      allWeeks
        .slice(displayFromIndex, toIndex + 1)
        .map((week) =>
          normalizeWeekCode(week.code)
        )
    )

    const capacity =
      generatedCapacity.filter((weekly) =>
        requestedWeekCodes.has(
          normalizeWeekCode(
            getWeekCode(weekly.week)
          )
        )
      )

    res.setHeader(
      "Cache-Control",
      "no-store, max-age=0"
    )

    const range = {
      from:
        allWeeks[displayFromIndex]?.code ||
        null,
      to:
        allWeeks[toIndex]?.code || null,
    }

    const canonicalContext = {
      capacityPlanId: capPlan._id,
      capacityPlanName: capPlan.name,
    }

    if (req.query.responseModel === "canonical") {
      return res.status(200).json({
        message: "Capacity generated.",
        canonicalCapacity:
          toCanonicalCapacity(
            capacity,
            canonicalContext
          ),
        range,
      })
    }

    const responseBody = {
      message: "Capacity generated.",
      capacity,
      range,
    }

    if (req.query.includeCanonical === "true") {
      responseBody.canonicalCapacity =
        toCanonicalCapacity(
          capacity,
          canonicalContext
        )
    }

    return res.status(200).json(responseBody)
  } catch (error) {
    console.error(
      "Capacity generation failed:",
      error
    )

    return res.status(500).json({
      message:
        "Unable to generate capacity.",
    })
  }
}
