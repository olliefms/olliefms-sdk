package org.olliefms.sdk

import java.io.File
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.olliefms.sdk.auth.AuthServer
import org.olliefms.sdk.auth.ClientCredentials
import org.olliefms.sdk.auth.DeviceCredential
import org.olliefms.sdk.models.CarrierStatementLineInput
import org.olliefms.sdk.models.CarrierStatementPreview
import org.olliefms.sdk.models.DevicesPairRequest
import org.olliefms.sdk.models.DocumentCreate
import org.olliefms.sdk.models.DocumentPatch
import org.olliefms.sdk.models.ExpenseCreate
import org.olliefms.sdk.models.HookTrailers
import org.olliefms.sdk.models.HookTrailersTrailersItem
import org.olliefms.sdk.models.HosHoursCreate
import org.olliefms.sdk.models.HosHoursCreateSplit
import org.olliefms.sdk.models.TabletHealth
import org.olliefms.sdk.models.InspectionReview
import org.olliefms.sdk.models.InspectionSubmission
import org.olliefms.sdk.models.InspectionSubmissionKindValues
import org.olliefms.sdk.models.InspectionSubmissionTruck
import org.olliefms.sdk.models.InspectionSubmissionTruckDefectsItem
import org.olliefms.sdk.models.InspectionSubmissionTruckItemsItem
import org.olliefms.sdk.models.TollChargeReviewValues
import org.olliefms.sdk.models.TripConfirm
import org.olliefms.sdk.models.V2ExportManifest
import org.olliefms.sdk.models.V2ExportManifestFilesItem
import org.olliefms.sdk.models.V2ExportManifestFormatValues
import org.olliefms.sdk.models.V2ExportManifestTables
import org.olliefms.sdk.models.V2ImportOptions
import org.olliefms.sdk.positions.MemoryPositionQueue
import org.olliefms.sdk.positions.PositionReporter

/** Against a real server, with the credentials integration/server.test.ts left in the file OLLIE_STATE names. */
@EnabledIfEnvironmentVariable(named = "OLLIE_STATE", matches = ".+")
class IntegrationTest {
    @Serializable
    private data class State(
        val baseUrl: String,
        val truckId: String,
        val tripId: String,
        val deviceId: String,
        val deviceSecret: String,
        val cabId: String,
        val pairingCode: String,
        val clientId: String,
        val clientSecret: String,
        val writerId: String,
        val writerSecret: String,
    )

    private val state by lazy { OllieJson.decodeFromString(State.serializer(), File(System.getenv("OLLIE_STATE")).readText()) }
    private val tablet by lazy { OllieClient(state.baseUrl, DeviceCredential(state.baseUrl, state.deviceId, state.deviceSecret)) }
    private val service by lazy {
        OllieClient(state.baseUrl, ClientCredentials(AuthServer.discover(state.baseUrl), state.clientId, state.clientSecret))
    }

    @Test
    fun `a tablet knows its truck and reports where it is`(): Unit = runBlocking {
        val me = tablet.me.get()
        assertEquals("device", me.kind)
        assertEquals(state.truckId, me.truck?.id)
        assertEquals(Reach.OWN, Operations.tripsList.reach(me.scopes, me.scopePrefix, me.features))
        assertTrue(Operations.hosHoursCreate.featureOn(me.features))
        val trip = tablet.trips.list(status = listOf("dispatched", "in_transit")).items.single()
        assertEquals(state.tripId, trip.id)
        val place = tablet.trips.get(trip.id).stops!!.single().facility
        assertEquals("1 Main St", place.address.line1)
        assertEquals("Gate 4, then dock 12", place.driverInstructions)
        assertEquals("+19015550100", place.contacts.single().phone)
        val tip = tablet.trips.tips(trip.id).items.single().tips.single()
        assertEquals("Low wire over the exit", tip.text)
        assertEquals(-90.0, tip.place?.lng)
        assertEquals(null, tip.votes)
        assertEquals(listOf(trip.stops!!.single().id), tablet.trips.route(trip.id).legs.map { it.stopId })
        val told = tablet.me.tripChanges().items.single()
        assertEquals("Call from the road" to "Text on arrival", told.changes.single().run { was?.text to now?.text })
        assertEquals(emptyList(), tablet.me.confirmTrip(trip.id, TripConfirm(told.version, told.driver.id)).items)
        // Nobody has entered hours for this driver.
        assertEquals(null, tablet.hos.available().items.single().entered)
        assertEquals(emptyList(), tablet.trips.list(status = listOf("completed")).items)
        assertEquals(400, assertFailsWith<OllieApiException> { tablet.trips.list(status = emptyList()) }.status)
        val reporter = PositionReporter(tablet, MemoryPositionQueue())
        assertTrue(reporter.record(40.5, -88.25, speedMph = 61.0))
        reporter.flush()
        val latest = service.positions.latest(truckId = state.truckId).items.single()
        assertEquals(40.5, latest.position.lat)
        assertEquals(61.0, latest.position.speedMph)
        assertTrue(latest.near!!.endsWith(", IL"), latest.near)
        // It needs no credential, and brand is null until the company has a name.
        assertEquals(4.0, OllieClient(state.baseUrl).brand.shown().theme?.radius)
    }

    @Test
    fun `a tablet pairs with a code, then unlocks with what it got`(): Unit = runBlocking {
        val paired = OllieClient(state.baseUrl).devices.pair(DevicesPairRequest(state.pairingCode))
        assertEquals(state.cabId, paired.truck.id)
        val cab = OllieClient(state.baseUrl, DeviceCredential(state.baseUrl, paired.device.id, paired.secret))
        val me = cab.me.get()
        assertEquals(paired.truck.unitNumber, me.truck?.unitNumber)
        assertEquals(true, me.tablet?.trip)
        assertTrue(me.brand.palette!!.tablet.dark.nav.matches(Regex("#[0-9a-f]{6}")))
        assertTrue(me.brand.menuColor != null)
        val driver = me.roster!!.single()
        assertTrue(driver.name.startsWith("Seated"))
        val book = cab.me.permitBook()
        assertTrue(book.lease!!.carrier.name.startsWith("Runs under"))
        assertEquals(state.cabId, book.missing.single { it.kind == "lease" }.holder.id)
        assertEquals(cab.me.changes(), withTimeout(10_000) { cab.me.changesStream().first() })
        cab.me.reportHealth(TabletHealth(appVersion = "1.0.0", batteryPercent = Opt.Value(80), onPower = Opt.Value(null)))

        // Left out, the split of the entry before is kept; null says there is none.
        val now = Instant.now()
        val hours = HosHoursCreate(
            driverId = driver.driverProfileId,
            asOf = now.toString(),
            status = "on_duty",
            driveMinutes = 400,
            windowMinutes = 500,
            cycleMinutes = 2000,
        )
        val rest = HosHoursCreateSplit(endedAt = now.minusSeconds(3600).toString(), minutes = 150)
        assertEquals(150, cab.hos.hours.create(hours.copy(split = Opt.Value(rest))).split?.minutes)
        assertEquals(150, cab.hos.hours.create(hours.copy(asOf = now.plusSeconds(1).toString())).split?.minutes)
        assertEquals(null, cab.hos.hours.create(hours.copy(asOf = now.plusSeconds(2).toString(), split = Opt.Value(null))).split)

        // The report the TypeScript tests signed is reviewed; the next one says its defect is still there, and adds one.
        val form = cab.me.inspectionForm()
        val last = form.toReview.single()
        val reviewed = cab.me.reviewInspection(last.id, InspectionReview(driver.name, driver.driverProfileId))
        assertEquals(driver.name, reviewed.units.single().reviews.single().name)
        val known = form.units.single().openDefects.single()
        val items = form.items.truck
        val (first, second) = items.filter { it.required }
        val report = InspectionSubmission(
            submissionId = UUID.randomUUID().toString(),
            kind = InspectionSubmissionKindValues.PRE_TRIP,
            truckId = state.cabId,
            inspectedAt = Instant.now().toString(),
            signedName = driver.name,
            driverId = driver.driverProfileId,
            truck = InspectionSubmissionTruck(
                items = items.map { InspectionSubmissionTruckItemsItem(it.key, if (it.key in setOf(first.key, second.key)) "defect" else "ok") },
                defects = listOf(
                    InspectionSubmissionTruckDefectsItem(defectId = known.id, itemKey = first.key, note = "Still there"),
                    InspectionSubmissionTruckDefectsItem(itemKey = second.key, description = "Loose"),
                ),
            ),
        )
        // Kept on the device until there is signal, it is read back the same.
        val kept = OllieJson.decodeFromString(InspectionSubmission.serializer(), OllieJson.encodeToString(InspectionSubmission.serializer(), report))
        assertEquals(report, kept)
        val signed = cab.me.submitInspection(kept)
        assertEquals(listOf(true, false), signed.units.single().defects.sortedBy { it.description == "Loose" }.map { it.seenAgain })
        assertEquals(signed.id, cab.me.submitInspection(report).id)

        // A trailer nobody recorded is hooked by its number and owner, then dropped.
        val theirs = HookTrailersTrailersItem(unitNumber = "K-${report.submissionId}", ownerName = Opt.Value("Landstar"), ownership = "carrier", type = "dry_van")
        val hooked = cab.me.hookTrailers(HookTrailers(listOf(theirs)))
        assertEquals(hooked.trailerIds, hooked.added)
        assertEquals(hooked.trailerIds, cab.me.hookTrailers(HookTrailers(listOf(HookTrailersTrailersItem(trailerId = hooked.added.single())))).trailerIds)
        assertEquals(emptyList(), cab.me.hookTrailers(HookTrailers(emptyList())).trailerIds)

        val used = OllieClient(state.baseUrl)
        assertEquals(401, assertFailsWith<OllieApiException> { used.devices.pair(DevicesPairRequest(state.pairingCode)) }.status)
    }

    @Test
    fun `a service account reads, and is refused what it may not`(): Unit = runBlocking {
        assertTrue(service.trucks.listAll().toList().any { it.id == state.truckId })
        val e = assertFailsWith<OllieApiException> { service.loads.list() }
        assertEquals("insufficient_scope", e.code)
        assertNotNull(service.events.list().items.first().type)
        val named = service.events.list(entityKind = "customer", order = "newest", limit = 1).items.single()
        assertEquals("SDK integration web app", named.clientName)
        assertNotNull(named.actorName)
    }

    @Test
    fun `a service account gets the figures it has the scopes for`(): Unit = runBlocking {
        val figures = service.performance.get(every = 14)
        assertEquals(2, figures.series.size)
        assertNotNull(figures.current.work)
        assertTrue(assertNotNull(figures.current.spending?.byCategory?.get("toll")) >= 12.5)
        assertTrue(assertNotNull(figures.trucks).any { it.id == state.truckId })
        assertNull(figures.current.revenue)
        assertNull(figures.customers)
    }

    @Test
    fun `a statement from a carrier is read and its lines before they are kept`(): Unit = runBlocking {
        val row = service.carrierStatements.listAll(status = listOf("void")).first()
        val statement = service.carrierStatements.get(row.id)
        assertEquals(listOf("earning", "deduction"), statement.lines.map { it.kind })
        assertEquals(900.0, statement.loads.single().paid)
        // Only a draft has a choice.
        assertNull(statement.loads.single().choice)
        assertEquals("Entered twice", statement.voided?.reason)
        val lines = listOf(CarrierStatementLineInput(description = "Fuel", amount = -20.0))
        val read = service.carrierStatements.preview(CarrierStatementPreview(row.customerId, lines = lines))
        assertEquals(-20.0, read.total)
        assertEquals("fuel", read.lines.single().category)
    }

    @Test
    fun `an account that only records expenses reads the answer`(): Unit = runBlocking {
        val writer = OllieClient(
            state.baseUrl,
            ClientCredentials(AuthServer.discover(state.baseUrl), state.writerId, state.writerSecret),
        )
        val body = ExpenseCreate(category = "wash", amount = 31.0, paidBy = "company", truckId = Opt.of(state.truckId))
        val recorded = writer.expenses.create(body)
        assertEquals(31.0, recorded.amount)
        assertNull(recorded.chargeTo)
        assertNull(recorded.truckId)
    }

    @Test
    fun `a payment to a driver outside a statement is on it and on its expenses`(): Unit = runBlocking {
        val paid = service.driverReimbursements.list(undone = "false", limit = 1).items.single()
        assertEquals(52.25, paid.amount)
        assertNull(paid.reference)
        assertNull(paid.undone)
        val undone = service.driverReimbursements.listAll(driverId = paid.driverId, undone = "true").toList().single()
        assertEquals("Wrong day", undone.undone?.reason)
        val expenses = service.expenses.list(driverId = paid.driverId).items
        assertEquals(setOf(paid.id), expenses.map { it.reimbursement?.id }.toSet())
        assertEquals(emptyList(), service.expenses.list(driverId = paid.driverId, owedToDriver = "true").items)
    }

    @Test
    fun `tolls are read plaza by plaza and added up`(): Unit = runBlocking {
        val account = service.tolls.listAccounts().items.last { it.name.startsWith("Bestpass") }
        // How the TypeScript tests' file was read: a column by its heading, or by its number.
        assertEquals("Txn Dt", account.csvFormat!!.columns!!.date!!.jsonPrimitive.content)
        assertEquals(2, account.csvFormat!!.columns!!.time!!.jsonPrimitive.int)
        val charges = service.tolls.listChargesAll(accountId = account.id, limit = 2).toList()
        assertEquals(listOf(7.25, 12.5, 30.0), charges.map { it.amount }.sorted())
        val disputed = charges.single { it.review == TollChargeReviewValues.DISPUTED }
        assertEquals("Not our tag", disputed.reviewNote)
        val day = disputed.occurredOn
        val month = service.tolls.totals(from = day, to = day, groupBy = "account").groups.single { it.key == account.id }
        assertEquals(49.75, month.tolls)
    }

    @Test
    fun `a document goes up and its page comes back`(): Unit = runBlocking {
        val pdf = "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n".toByteArray()
        val doc = service.documents.create(DocumentUpload(DocumentCreate(type = "other", title = Opt.Value("From Kotlin")), listOf(UploadPage(pdf, "a.pdf"))))
        assertEquals("From Kotlin", doc.title)
        service.documents.pageContent(doc.id, 1).use { assertTrue(pdf.contentEquals(it.bytes())) }
        assertEquals(emptyList(), doc.about)
        // The TypeScript tests' document, for whoever drives a truck.
        val shared = service.documents.listAll(q = "A filed", shared = "true", sort = "-createdAt").first()
        assertEquals("truck", shared.about!!.single().kind)
        val audience = shared.audience.single()
        assertEquals(shared.about!!.single().id, audience.id)
        assertEquals(listOf(audience), service.documents.update(shared.id, DocumentPatch(audience = Opt.Value(listOf(audience)))).audience)
    }

    @Test
    fun `an export from v2 is sent in parts`(): Unit = runBlocking {
        val bytes = "%PDF-1.4 ${UUID.randomUUID()}".toByteArray()
        val sha = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
        val files = listOf(V2ExportManifestFilesItem(sha, bytes.size.toLong()))
        val started = service.v2Import.start(V2ExportManifest(V2ExportManifestFormatValues.OLLIEFMS_V2_EXPORT, 1.0, tables = V2ExportManifestTables(), files = files))
        assertEquals(listOf(sha), started.upload!!.missing)
        assertEquals("upload-incomplete", assertFailsWith<OllieApiException> { service.v2Import.`try`(V2ImportOptions()) }.code)
        service.v2Import.sendPart(sha, bytes.toRequestBody("application/octet-stream".toMediaType()))
        val now = service.v2Import.get()
        assertTrue(now.upload!!.complete)
        // The TypeScript tests' trial run.
        assertEquals("none", now.runs.first().options.payFrom)
        assertEquals(now.runs.first(), service.v2Import.getRun(now.runs.first().id))
        service.v2Import.discard()
        assertEquals(null, service.v2Import.get().upload)
    }

    @Test
    fun `an event stream replays from an id`(): Unit = runBlocking {
        val known = service.events.list(entityKind = "customer").items
        val next = async { service.events.stream(entityKind = "customer", options = StreamOptions(lastEventId = known[0].id)).first() }
        val got = withTimeout(10_000) { next.await() }
        assertEquals(known[1].id, got.id)
        assertEquals(known[1].type, got.type)
        assertEquals("sdk-web", got.clientId)
    }
}
