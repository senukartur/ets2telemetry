import type {AdrClass, AppLanguage} from '../../../../packages/contracts/src';

export type {AppLanguage};

export type I18nKey =
 | 'nav.qualification'
 | 'upload.companionScope'
 | 'upload.intro'
 | 'upload.connection'
 | 'upload.unconfigured'
 | 'upload.origin'
 | 'upload.step1'
 | 'upload.step2'
 | 'upload.step3'
 | 'upload.token'
 | 'upload.newToken'
 | 'upload.show'
 | 'upload.hide'
 | 'upload.save'
 | 'upload.replace'
 | 'upload.replaceHint'
 | 'upload.confirmTitle'
 | 'upload.scope'
 | 'upload.binding'
 | 'upload.historyDriver'
 | 'upload.preview'
 | 'upload.confirm'
 | 'upload.cancel'
 | 'upload.retryCancel'
 | 'upload.commit'
 | 'upload.status'
 | 'upload.accountId'
 | 'upload.companyId'
 | 'upload.identityEpoch'
 | 'upload.details'
 | 'upload.connectedTitle'
 | 'upload.authTitle'
 | 'upload.authNote'
 | 'upload.credentialTitle'
 | 'upload.disconnect'
 | 'upload.disconnectQuestion'
 | 'upload.disconnectNote'
 | 'upload.firstSync'
 | 'upload.lastUpload'
 | 'upload.never'
 | 'upload.chip.syncing'
 | 'upload.chip.attention'
 | 'upload.chip.offline'
 | 'upload.chip.auth'
 | 'upload.sync.counting'
 | 'upload.sync.countingNote'
 | 'upload.sync.empty'
 | 'upload.sync.emptyNote'
 | 'upload.sync.done'
 | 'upload.sync.doneNote'
 | 'upload.sync.syncing.one'
 | 'upload.sync.syncing.few'
 | 'upload.sync.syncing.many'
 | 'upload.sync.syncing.other'
 | 'upload.sync.syncingNote'
 | 'upload.sync.preparing'
 | 'upload.sync.attention.one'
 | 'upload.sync.attention.few'
 | 'upload.sync.attention.many'
 | 'upload.sync.attention.other'
 | 'upload.sync.remaining.one'
 | 'upload.sync.remaining.few'
 | 'upload.sync.remaining.many'
 | 'upload.sync.remaining.other'
 | 'upload.sync.attentionNote'
 | 'upload.sync.offline'
 | 'upload.sync.offlineNote'
 | 'upload.sync.offlineUnknown'
 | 'upload.sync.auth'
 | 'upload.sync.authNote'
 | 'upload.sync.authUnknown'
 | 'upload.problems'
 | 'upload.problem.identity.one'
 | 'upload.problem.identity.few'
 | 'upload.problem.identity.many'
 | 'upload.problem.identity.other'
 | 'upload.problem.identityNote'
 | 'upload.problem.held.one'
 | 'upload.problem.held.few'
 | 'upload.problem.held.many'
 | 'upload.problem.held.other'
 | 'upload.problem.heldNote'
 | 'upload.problem.pressure'
 | 'upload.problem.pressureNote'
 | 'upload.openJournal'
 | 'upload.assessed'
 | 'upload.column'
 | 'upload.state.loading'
 | 'upload.state.unavailable'
 | 'upload.state.disconnected'
 | 'upload.state.verifying'
 | 'upload.state.confirmation-required'
 | 'upload.state.connecting'
 | 'upload.state.connected'
 | 'upload.state.paused'
 | 'upload.state.stopping'
 | 'upload.state.confirming'
 | 'upload.state.cancelling'
 | 'upload.state.cancel-failed'
 | 'upload.state.disconnecting'
 | 'upload.error.INVALID_TOKEN'
 | 'upload.error.UNCONFIGURED'
 | 'upload.error.ENCRYPTION_UNAVAILABLE'
 | 'upload.error.CREDENTIAL_UNAVAILABLE'
 | 'upload.error.AUTHENTICATION'
 | 'upload.error.CONFIGURATION'
 | 'upload.error.RECONCILIATION'
 | 'upload.error.VALIDATION'
 | 'upload.error.NETWORK'
 | 'upload.error.TIMEOUT'
 | 'upload.error.BUSY'
 | 'upload.error.CANCELLED'
 | 'upload.error.RETIRED'
 | 'upload.error.STORAGE_UNAVAILABLE'
 | 'upload.error.UNSUPPORTED_CONTRACT'
 | 'upload.row.unavailable'
 | 'upload.row.unbound'
 | 'upload.row.identity-pending'
 | 'upload.row.pending'
 | 'upload.row.queued'
 | 'upload.row.sending'
 | 'upload.row.held'
 | 'upload.row.sent'
 | 'upload.rowReason.validation'
 | 'upload.rowReason.reconciliation'

 | 'hm.ratio' | 'hm.recoverable'
 | 'hm.diagnostic.settings-changing' | 'hm.diagnostic.settings-unavailable' | 'hm.diagnostic.profile-verification'
 | 'hm.diagnostic.source-changed' | 'hm.diagnostic.guard-deadline' | 'hm.diagnostic.session-transition'
 | 'hm.diagnostic.storage-failure' | 'hm.diagnostic.rule-failed'
 | 'np.title'
 | 'np.enabled'
 | 'np.source'
 | 'np.automatic'
 | 'np.style'
 | 'np.minimal'
 | 'np.full'
 | 'np.opacity'
 | 'np.edit'
 | 'np.done'
 | 'np.cancel'
 | 'np.reset'
 | 'np.drag'
 | 'np.focus'
 | 'np.paused'
 | 'np.failed'
 | 'np.state.disabled'
 | 'np.state.waiting'
 | 'np.state.playing'
 | 'np.state.paused'
 | 'np.state.no-session'
 | 'np.state.unavailable'
 | 'np.state.stopped'
 | 'np.state.error'
 | 'ui.moneyBasisKnown' | 'ui.moneyBasisUnknown' | 'ui.coverageUnknown'
  | "copy.speed"
  | "copy.gear"
  | "copy.engine-rpm"
  | "copy.cruise-control"
  | "copy.speed-limit"
  | "copy.fuel"
  | "copy.fuel-capacity"
  | "copy.fuel-level"
  | "copy.sdk-average-consumption"
  | "copy.estimated-range"
  | "copy.odometer"
  | "copy.route-remaining"
  | "copy.game-time"
  | "copy.delivery-deadline"
  | "copy.next-mandatory-break"
  | "copy.rest-state"
  | "copy.cargo"
  | "copy.source-city"
  | "copy.source-company"
  | "copy.destination-city"
  | "copy.destination-company"
  | "copy.cargo-mass"
  | "copy.job-market"
  | "copy.special-job"
  | "copy.cargo-loaded"
  | "copy.planned-distance"
  | "copy.expected-income"
  | "copy.truck"
  | "copy.license-plate"
  | "copy.trailers"
  | "copy.world-position"
  | "copy.heading"
  | "copy.game-mode"
  | "copy.lost-events"
  | "copy.not-yet-observed"
  | "copy.not-provided-by-the-game"
  | "copy.invalid-reading"
  | "copy.not-carried-by-this-protocol"
  | "copy.not-current"
  | "copy.no-consumption-recorded"
  | "copy.no-trailer-attached"
  | "copy.sdk-mean-not-a-trip-average"
  | "copy.mostly-static-in-ats-per-the-sdk-header"
  | "copy.the-game-s-estimate"
  | "copy.from-the-job-offer-excludes-ferries"
  | "copy.game-time-2"
  | "copy.game-world-coordinates-not-gps"
  | "copy.cargo-market-jobs-only"
  | "copy.driving"
  | "copy.distance"
  | "copy.time"
  | "copy.job"
  | "copy.vehicle"
  | "copy.position"
  | "copy.live"
  | "copy.journal"
  | "copy.trip-journal"
  | "copy.refresh"
  | "copy.loading"
  | "copy.previous"
  | "copy.next"
  | "copy.back-to-the-list"
  | "copy.details"
  | "copy.delete-trip"
  | "copy.delete-trip-warning"
  | "copy.delete-permanently"
  | "copy.deleting"
  | "copy.delete-trip-cancel"
  | "copy.game"
  | "copy.outcome"
  | "copy.recording"
  | "copy.all"
  | "copy.no-trips-recorded"
  | "copy.no-trips-match-these-filters"
  | "copy.no-more-trips"
  | "copy.no-more-events-in-this-window"
  | "copy.no-more-completeness-intervals"
  | "copy.no-more-one-second-samples"
  | "copy.the-journal-could-not-be-shown-open-the-live-tab-and-then-the-journa"
  | "copy.game-history-recording-is-off-in-this-version-so-no-game-trips-are-r"
  | "copy.the-journal-request-was-refused"
  | "copy.page-page-the-journal-does-not-update-by-itself-use-refresh"
  | "copy.unavailable"
  | "copy.empty"
  | "copy.none"
  | "copy.not-yet-in-progress"
  | "copy.none-no-delivery-or-cancellation"
  | "copy.none-not-delivered"
  | "copy.summary"
  | "copy.completeness"
  | "copy.timeline"
  | "copy.samples"
  | "copy.completeness-intervals-recorded-for-this-trip-count"
  | "copy.no-completeness-intervals-were-recorded-for-this-trip"
  | "copy.no-events-in-this-window"
  | "copy.no-one-second-samples-were-recorded-for-this-trip"
  | "copy.no-samples-for-seconds-s"
  | "copy.source-restarted"
  | "copy.showing-the-latest-shown-of-total-trailer-configurations"
  | "copy.no-truck-was-recorded-for-this-trip-a-trip-whose-recording-started-d"
  | "copy.no-trailer-was-recorded-for-this-trip-a-trip-whose-recording-started"
  | "copy.amounts-are-the-exact-game-values-they-are-never-converted-netted-or"
  | "copy.this-trip-has-more-than-5-000-amounts-no-totals-are-shown-so-a-parti"
  | "copy.none-recorded"
  | "copy.count-amounts"
  | "copy.1-amount"
  | "copy.count-unavailable-reason"
  | "copy.times-are-the-recorded-utc-labels-shown-in-local-time"
  | "copy.annotation-completeness-unchanged"
  | "copy.eventseq-first-last"
  | "copy.events-of-the-trip-s-plugin-session-from-eventseq-from-the-trip-is-i"
  | "copy.events-of-the-trip-s-plugin-session-from-eventseq-from-through-throu"
  | "copy.events-of-the-trip-s-plugin-session-from-eventseq-from-through-throu-2"
  | "copy.events-of-the-trip-s-plugin-session-from-eventseq-from-to-the-end-of"
  | "copy.this-trip-was-closed-before-schema-version-2-so-its-window-is-unknow"
  | "copy.changed-during-the-trip"
  | "copy.mode-unconfirmed"
  | "copy.synthetic-test-database-never-game-history"
  | "copy.replay-test-database-never-game-history"
  | "copy.the-telemetry-service-is-not-available-right-now-try-again-when-it-i"
  | "copy.the-database-is-still-opening-try-again-in-a-moment"
  | "copy.the-database-is-unavailable-cause"
  | "copy.the-journal-is-busy-with-other-requests-try-again"
  | "copy.the-journal-did-not-answer-in-time-try-again"
  | "copy.this-trip-is-not-in-the-database"
  | "copy.the-journal-could-not-be-read"
  | "copy.export-json"
  | "copy.exporting"
  | "copy.uninstalling-ets2telemetry-removes-its-local-trip-history-and-settin"
  | "copy.saved-the-trip-as-json-events-events-intervals-completeness-interval"
  | "copy.export-cancelled-nothing-was-written"
  | "copy.the-export-request-was-refused"
  | "copy.that-location-cannot-be-used-choose-a-folder-outside-the-ets2telemet"
  | "copy.the-file-could-not-be-written-a-file-that-already-had-this-name-is-u"
  | "copy.another-export-is-still-running-try-again-when-it-has-finished"
  | "copy.the-export-stopped-because-ets2telemetry-is-exiting-nothing-was-writ"
  | "copy.in-progress"
  | "copy.delivered"
  | "copy.cancelled"
  | "copy.no-outcome"
  | "copy.delivery-outcome"
  | "copy.job-cleared"
  | "copy.a-different-job-started"
  | "copy.the-game-or-plugin-restarted"
  | "copy.a-loaded-save-or-game-time-change"
  | "copy.events-were-lost"
  | "copy.complete"
  | "copy.partial"
  | "copy.unknown"
  | "copy.not-observed"
  | "copy.single-player"
  | "copy.convoy"
  | "copy.strong-evidence"
  | "copy.weak-evidence-not-confirmed"
  | "copy.no-evidence"
  | "copy.module-scan"
  | "copy.process-scan"
  | "copy.no-detection"
  | "copy.not-connected"
  | "copy.storage-unavailable"
  | "copy.missing-one-second-samples"
  | "copy.discontinuity"
  | "copy.restored-database"
  | "copy.opened-while-a-save-was-loading"
  | "copy.accounting-chain-break"
  | "copy.menu-job-acceptance"
  | "copy.recording-started-during-the-job"
  | "copy.job-began-before-recording"
  | "copy.continues-a-trip-closed-by-a-restart"
  | "copy.lost-events-2"
  | "copy.continues-a-trip-closed-by-a-discontinuity"
  | "copy.continues-a-trip-whose-job-was-cleared"
  | "copy.save-reloaded"
  | "copy.save-loaded"
  | "copy.source-disconnected"
  | "copy.loaded-job-unverified"
  | "copy.loaded-job-coverage-confirmed"
  | "copy.paused-reconnect"
  | "copy.telemetry-service-restarted"
  | "copy.readings-missing"
  | "copy.truck-changed"
  | "copy.clock-label-jumped-back"
  | "copy.odometer-went-back"
  | "copy.odometer-jumped"
  | "copy.game-time-jumped"
  | "copy.position-jumped"
  | "copy.possible-roadside-assistance"
  | "copy.refuelled"
  | "copy.samples-could-not-be-stored-in-time"
  | "copy.database-behind-the-plugin"
  | "copy.other"
  | "copy.job-configured"
  | "copy.job-cleared-2"
  | "copy.truck-configured"
  | "copy.truck-cleared"
  | "copy.trailer-configured"
  | "copy.trailer-detached"
  | "copy.game-paused"
  | "copy.game-resumed"
  | "copy.game-timers-restarted"
  | "copy.game-time-went-back"
  | "copy.fine"
  | "copy.toll"
  | "copy.ferry"
  | "copy.train"
  | "copy.game-mode-detected"
  | "copy.this-trip"
  | "copy.this-trip-before-the-cargo-was-loaded"
  | "copy.free-driving"
  | "copy.ambiguous"
  | "copy.another-trip"
  | "copy.fines"
  | "copy.tolls"
  | "copy.ferries"
  | "copy.trains"
  | "copy.trip"
  | "copy.money"
  | "copy.delivery"
  | "copy.one-second-samples"
  | "copy.started"
  | "copy.ended"
  | "copy.trip-id"
  | "copy.plugin-session"
  | "copy.opened-by"
  | "copy.route"
  | "copy.observed-distance"
  | "copy.delivered-distance"
  | "copy.fuel-used"
  | "copy.revenue"
  | "copy.penalty"
  | "copy.revenue-or-penalty"
  | "copy.job-recorded-from"
  | "copy.xp-earned"
  | "copy.cargo-damage"
  | "copy.delivery-duration"
  | "copy.auto-park-used"
  | "copy.auto-load-used"
  | "copy.brand"
  | "copy.model"
  | "copy.plate-country"
  | "copy.body-type"
  | "copy.trailer-number"
  | "copy.trailer-number-brand"
  | "copy.trailer-number-model"
  | "copy.trailer-number-body-type"
  | "copy.trailer-number-license-plate"
  | "copy.first-sample"
  | "copy.last-sample"
  | "copy.event"
  | "copy.detail"
  | "copy.belongs-to"
  | "copy.kind"
  | "copy.cause"
  | "copy.start"
  | "copy.end"
  | "copy.events"
  | "copy.job-offer-excludes-ferries"
  | "copy.odometer-while-recording"
  | "copy.reported-by-the-game"
  | "copy.while-recording-refuels-excluded"
  | "copy.job-offer"
  | "copy.job-event-eventseq"
  | "copy.checkpoint-recording-started-during-the-job"
  | "copy.checkpoint-at-eventseq-eventseq-recording-started-during-the-job"
  | "copy.no-job-reported"
  | "copy.job-unavailable"
  | "copy.protocol-v1-source"
  | "copy.count-of-lost-events-reported-by-the-source-not-a-recording-complete"
  | "copy.game-plugin"
  | "copy.connection"
  | "copy.bundled-plugin-version-hash"
  | "copy.bundled-plugin-not-checked-yet"
  | "copy.checking-the-game-folders"
  | "copy.manage-the-plugin-for-this-game"
  | "copy.choose-game-folder"
  | "copy.retry"
  | "copy.show-plugin-file"
  | "copy.open-game-plugins-folder"
  | "copy.steam-folder-number"
  | "copy.chosen-folder"
  | "copy.no-game-folder-found-yet"
  | "copy.not-searched-in-this-launch"
  | "copy.a-file-with-the-plugin-s-name-that-this-application-did-not-install"
  | "copy.the-plugin-file-in-this-folder-could-not-be-read-or-checked-so-it-is"
  | "copy.installed-plugin-version-hash"
  | "copy.unknown-version"
  | "copy.last-problem-reason"
  | "copy.1-more-steam-folder-of-this-game-is-not-listed-the-plugin-is-not-ins"
  | "copy.count-more-steam-folders-of-this-game-are-not-listed-the-plugin-is-n"
  | "copy.to-install-it-by-hand-close-the-game-copy-the-plugin-file-into-the-g"
  | "copy.to-remove-it-by-hand-close-the-game-delete-the-plugin-file-from-the"
  | "copy.the-request-failed-nothing-changed"
  | "copy.game-folder-saved-the-plugin-is-being-set-up-there"
  | "copy.no-folder-chosen-nothing-changed"
  | "copy.the-plugin-file-is-shown-in-explorer"
  | "copy.the-bundled-plugin-file-is-not-available-nothing-was-shown"
  | "copy.test-mode-plugin-setup-works-only-inside-a-test-folder"
  | "copy.plugin-setup-is-off-in-this-launch-a-development-test-or-opt-out-lau"
  | "copy.looking-for-the-game"
  | "copy.found-through-steam"
  | "copy.not-found-in-the-steam-libraries-choose-the-game-folder-if-it-is-ins"
  | "copy.steam-was-not-found-choose-the-game-folder-if-the-game-is-installed"
  | "copy.steam-s-library-list-could-not-be-read-only-the-main-steam-folder-wa"
  | "copy.a-chosen-game-folder-is-in-use"
  | "copy.the-chosen-game-folder-is-no-longer-a-separate-valid-game-folder-it"
  | "copy.installed"
  | "copy.older-version-installed"
  | "copy.not-installed"
  | "copy.not-managed-game-excluded"
  | "copy.blocked"
  | "copy.setting-up"
  | "copy.the-game-is-running-the-plugin-is-changed-after-you-close-it"
  | "copy.truckersmp-is-running-the-plugin-is-changed-after-you-close-it"
  | "copy.haulmp-is-running-the-plugin-is-changed-after-you-close-it"
  | "copy.another-program-is-using-the-plugin-file-it-is-tried-again-later"
  | "copy.windows-denied-access-to-the-game-s-plugins-folder"
  | "copy.the-plugin-file-is-read-only-it-is-left-as-it-is"
  | "copy.a-file-with-the-plugin-s-name-that-this-application-did-not-install-2"
  | "copy.the-game-s-folders-are-linked-elsewhere-they-are-not-changed"
  | "copy.the-disk-is-full"
  | "copy.the-game-folder-could-not-be-read-or-written"
  | "copy.the-copied-plugin-did-not-match-the-bundled-one-nothing-was-kept"
  | "copy.running-games-could-not-be-checked-it-is-tried-again-shortly"
  | "copy.the-plugin-setup-record-could-not-be-saved-or-is-from-a-newer-versio"
  | "copy.the-bundled-plugin-is-missing-or-damaged-reinstall-ets2telemetry"
  | "copy.this-folder-cannot-be-used-choose-a-local-game-folder-outside-the-et"
  | "copy.this-folder-is-not-a-game-folder-of-this-game"
  | "copy.this-folder-holds-the-other-game"
  | "copy.the-game-s-folders-in-this-folder-are-linked-elsewhere-it-cannot-be"
  | "copy.this-game-folder-is-already-found-through-steam"
  | "copy.plugin-setup-is-off-in-this-launch"
  | "copy.the-plugin-setup-record-could-not-be-saved"
  | "copy.a-folder-dialog-is-already-open"
  | "copy.the-telemetry-service-is-not-running-see-application-status"
  | "copy.receiving-telemetry-from-the-selected-source"
  | "copy.no-game-is-selected-as-the-source-choose-euro-truck-simulator-2-or-a"
  | "copy.not-checked-plugin-setup-is-off-in-this-launch"
  | "copy.the-selected-game-was-not-found-choose-its-game-folder-below"
  | "copy.windows-did-not-allow-the-plugin-file-in-a-game-folder-to-be-read-or"
  | "copy.a-file-that-this-application-did-not-install-is-in-place-of-the-plug"
  | "copy.an-older-plugin-is-installed-if-its-folder-line-below-says-it-waits"
  | "copy.the-plugin-is-changed-automatically-once-the-game-truckersmp-or-the"
  | "copy.the-bundled-plugin-is-missing-or-damaged-reinstall-ets2telemetry-2"
  | "copy.the-plugin-could-not-be-checked-in-a-game-folder-see-the-folder-line"
  | "copy.the-plugin-is-not-installed-in-a-game-folder-turn-on-manage-the-plug"
  | "copy.the-game-s-plugin-could-not-be-connected-or-it-is-incompatible-and-t"
  | "copy.the-plugin-is-in-place-start-the-game-to-connect"
  | "copy.a-game-folder-still-holds-an-older-plugin-if-its-folder-line-says-it"
  | "copy.another-folder-of-this-game-could-not-be-changed-because-windows-den"
  | "copy.another-folder-of-this-game-holds-a-file-that-this-application-did-n"
  | "copy.another-folder-of-this-game-is-changed-once-the-game-truckersmp-or-t"
  | "copy.the-bundled-plugin-is-missing-or-damaged-so-another-folder-of-this-g"
  | "copy.the-plugin-could-not-be-checked-in-another-folder-of-this-game-see-i"
  | "copy.another-folder-of-this-game-does-not-hold-the-plugin-see-its-line-be"
  | "copy.export-diagnostics"
  | "copy.saves-one-json-file-with-versions-states-and-recent-log-codes-withou"
  | "copy.diagnostics-saved"
  | "copy.the-diagnostics-export-request-failed"
  | "copy.another-diagnostics-export-is-still-running"
  | "copy.the-diagnostics-could-not-be-collected-nothing-was-written"
  | "copy.the-save-dialog-could-not-be-opened-nothing-was-written"
  | "copy.uninstall-ets2telemetry"
  | "copy.uninstalling-deletes-your-local-data"
  | "copy.your-local-trip-history-which-is-not-synchronized-anywhere-is-delete"
  | "copy.your-settings-logs-captures-and-synthetic-recordings-are-deleted-as"
  | "copy.trip-exports-you-saved-elsewhere-stay-where-they-are"
  | "copy.the-ets2telemetry-game-plugin-is-removed-from-your-game-folders-whil"
  | "copy.uninstall-ets2telemetry-2"
  | "copy.checking-your-game-folders"
  | "copy.uninstalling-is-available-only-in-an-installed-copy-of-ets2telemetry"
  | "copy.uninstall-cancelled-nothing-was-changed"
  | "copy.removing-ets2telemetry-the-application-closes-now-and-windows-finish"
  | "copy.ets2telemetry-was-not-uninstalled-and-nothing-was-changed-reason"
  | "copy.ets2telemetry-was-not-uninstalled-reason-before-it-stopped-it-had-re"
  | "copy.target-reason"
  | "copy.ets2telemetry-was-not-uninstalled-reason"
  | "copy.the-uninstall-request-was-refused"
  | "copy.the-game-is-running-close-it-then-try-again"
  | "copy.truckersmp-is-running-close-it-then-try-again"
  | "copy.haulmp-is-running-close-it-then-try-again"
  | "copy.another-program-is-using-the-plugin-file-close-it-then-try-again"
  | "copy.the-plugin-file-is-read-only-clear-its-read-only-attribute-then-try"
  | "copy.the-game-folder-holds-unexpected-entries-so-it-is-not-changed"
  | "copy.the-game-s-folders-are-linked-elsewhere-so-they-are-not-changed"
  | "copy.the-disk-is-full-2"
  | "copy.the-game-folder-could-not-be-read-or-written-2"
  | "copy.the-plugin-file-could-not-be-checked"
  | "copy.running-games-could-not-be-checked-try-again-in-a-moment"
  | "copy.the-plugin-setup-record-could-not-be-used"
  | "copy.the-bundled-plugin-is-missing-or-damaged"
  | "copy.the-game-folder-is-not-available-right-now-for-example-a-disconnecte"
  | "copy.checking-the-game-folders-took-too-long-try-again"
  | "copy.the-plugin-setup-record-is-damaged-so-the-game-folders-are-not-known"
  | "copy.the-plugin-setup-record-was-written-by-a-newer-version-of-ets2teleme"
  | "copy.the-plugin-setup-record-could-not-be-read-try-again"
  | "copy.the-install-folder-does-not-match-this-windows-user-s-local-applicat"
  | "copy.the-install-folder-is-not-laid-out-as-expected"
  | "copy.the-data-folder-is-a-link-to-another-location-so-it-is-not-deleted-r"
  | "copy.this-test-installation-is-not-marked-correctly"
  | "copy.an-uninstall-is-already-in-progress"
  | "copy.an-update-is-being-downloaded-or-installed"
  | "copy.the-confirmation-could-not-be-shown"
  | "copy.the-uninstall-record-could-not-be-written-to-the-data-folder"
  | "copy.an-unexpected-error-stopped-it-nothing-more-was-removed-run-the-unin"
  | "copy.game-steam-folder-number"
  | "copy.game-chosen-folder"
  | "copy.game-a-folder-that-is-no-longer-listed"

  | 'ui.unavailable' | 'ui.planned' | 'ui.accountNote' | 'ui.diagnostics' | 'ui.details' | 'ui.help' | 'ui.helpNote' | 'ui.chartPage' | 'ui.cargoDamageChart' | 'ui.chartNote' | 'ui.actualUnavailable' | 'ui.searchPlanned' | 'ui.status.connected' | 'ui.status.paused' | 'ui.status.waiting' | 'ui.status.stale' | 'ui.status.disconnected' | 'ui.status.incompatible' | 'ui.status.unavailable' | 'ui.status.restarting' | 'ui.status.service-failed' | 'ui.plugin' | 'ui.origin' | 'ui.current' | 'ui.notCurrent' | 'ui.observedProgress' | 'ui.readOnly'
  | 'app.name' | 'app.sub' | 'app.window'
  | 'nav.live' | 'nav.hardMode' | 'nav.journal' | 'nav.settings' | 'nav.account' | 'nav.group.drive' | 'nav.group.app' | 'nav.group.company'
  | 'tag.later' | 'tag.planned' | 'side.exit' | 'side.lang'
  | 'rec.recording' | 'rec.trip' | 'rec.paused' | 'rec.pausedSub'
  | 'rec.waiting' | 'rec.waitingSub' | 'rec.lost' | 'rec.lostSub'
  | 'chip.game.live' | 'chip.game.paused' | 'chip.game.waiting' | 'chip.game.lost'
  | 'chip.plugin' | 'chip.hm.pass' | 'chip.hm.fail' | 'chip.hm.lost' | 'chip.sync'
  | 'mode.sp' | 'mode.tmp' | 'mode.haulmp' | 'stale' | 'paused'
  | 'live.title' | 'live.speed' | 'live.gear' | 'live.rpm' | 'live.fuel' | 'live.of' | 'live.range' | 'live.rangeNote'
  | 'live.cons' | 'live.consNote' | 'live.consNoteAts'
  | 'live.job' | 'live.market.freight' | 'live.market.cargo' | 'live.driven' | 'live.remaining' | 'live.planned' | 'live.plannedNote' | 'live.routeProgress'
  | 'live.deadline' | 'live.breakSoon' | 'live.breakDue' | 'live.breakBadge' | 'live.cruiseOff' | 'live.speedLimitNone' | 'live.income' | 'live.trip' | 'live.realTime' | 'live.gameTime' | 'live.fuelUsed' | 'live.recording'
  | 'live.truck' | 'live.plate' | 'live.trailer' | 'live.odometer' | 'live.session' | 'live.clock' | 'live.mode' | 'live.protocol' | 'live.lostEvents'
  | 'live.waitTitle' | 'live.waitText'
  | 'complete.complete' | 'complete.partial' | 'complete.unknown'
  | 'hm.title' | 'hm.active' | 'hm.inactive' | 'hm.lost' | 'hm.count'
  | 'hm.lostText' | 'hm.tripYes' | 'hm.tripNo'
  | 'hm.profile' | 'hm.file' | 'hm.read' | 'hm.recheck'
  | 'hm.col.setting' | 'hm.col.required' | 'hm.col.detected' | 'hm.fix'
  | 'hm.rule'
  | 'hm.c.fuel' | 'hm.c.airbrake' | 'hm.c.police' | 'hm.c.fatigue' | 'hm.c.limiter'
  | 'hm.c.truckstab' | 'hm.c.trailerstab' | 'hm.c.parking' | 'hm.c.rain' | 'hm.c.events' | 'hm.c.brake' | 'hm.c.traffic' | 'hm.c.coupling'
  | 'val.on' | 'val.off' | 'val.expert' | 'val.simple'
  | 'j.title' | 'j.all' | 'j.outcome' | 'j.recording' | 'j.anyOutcome' | 'j.anyRecording' | 'j.search' | 'j.otherJobType' | 'j.unknownJobType' | 'j.export' | 'j.refresh'
  | 'cargo.fragile' | 'cargo.valuable' | 'cargo.adr' | 'cargo.heavy' | 'cargo.unknown' | `cargo.adrClass.${AdrClass}`
  | 'col.started' | 'col.game' | 'col.cargo' | 'col.route' | 'col.distance' | 'col.money' | 'col.outcome' | 'col.recording' | 'col.sync'
  | 'col.jobType' | 'col.jobShort' | 'col.income' | 'j.filters' | 'j.tripsTable' | 'j.mode' | 'j.anyMode' | 'j.anyJobType' | 'j.jobOther' | 'j.modeUnknown'
  | 'j.openTrip' | 'j.showing' | 'j.syncNote' | 'j.syncNoteList' | 'j.trips.one' | 'j.trips.few' | 'j.trips.many' | 'j.trips.other' | 'j.hours'
  | 'j.clearFilter' | 'j.reset' | 'j.found' | 'j.range' | 'j.pages' | 'j.previousPage' | 'j.nextPage' | 'j.retry'
  | 'j.of' | 'j.expected' | 'j.page' | 'j.prev' | 'j.next' | 'j.count'
  | 'out.open' | 'out.delivered' | 'out.late' | 'out.cancelled' | 'out.none'
  | 'sync.sent' | 'sync.queued' | 'sync.error' | 'sync.none'
  | 'j.emptyTitle' | 'j.emptyText' | 'j.specialTransport' | 'j.worldOfTrucks'
  | 'tr.mileage' | 'tr.cargoMass' | 'tr.damage' | 'tr.cargoCard' | 'tr.cargo' | 'tr.properties' | 'tr.conditions' | 'tr.gameMode' | 'tr.jobType' | 'tr.recording' | 'tr.moneyFuel' | 'tr.expectedIncome' | 'tr.history' | 'tr.hJob' | 'tr.hRecording' | 'tr.hDelivered' | 'tr.hCancelled' | 'tr.hEnded' | 'tr.hOpen' | 'tr.hSite' | 'tr.hmYes' | 'tr.hmNo' | 'tr.hmNone' | 'tr.technical' | 'tr.technicalNote' | 'tr.notRecorded' | 'tr.unknownProps' | 'tr.noProps' | 'tr.charges' | 'tr.chargesLoading' | 'tr.chargesNone' | 'tr.chargesMore' | 'tr.chargesCut' | 'tr.chargesDiscarded' | 'tr.qualRules' | 'tr.qualFailed'
  | 'tr.back' | 'tr.distance' | 'tr.planned' | 'tr.delivered' | 'tr.revenue' | 'tr.penalty' | 'tr.expected'
  | 'tr.time' | 'tr.gameTime' | 'tr.fuel' | 'tr.fuelNote'
  | 'tr.gameDistance' | 'tr.odometer' | 'j.qty.partial' | 'j.qty.partialReasons' | 'j.qty.truck-change' | 'j.qty.position-jump' | 'j.qty.transfer' | 'j.qty.reading-hole'
  | 'j.qty.recording-gap' | 'j.qty.recording-boundary' | 'j.qty.unsupported' | 'j.qty.bridged' | 'j.qty.restored' | 'j.membershipPending' | 'j.membershipPendingHint'
  | 'tr.tab.summary' | 'tr.tab.timeline' | 'tr.tab.completeness' | 'tr.speed' | 'tr.samples' | 'tr.gap'
  | 'tr.money' | 'tr.moneySubtotal' | 'tr.fines' | 'tr.tolls' | 'tr.ferry' | 'tr.hmStart' | 'tr.hmEnd' | 'tr.hmSnapshot' | 'tr.truck'
  | 'tr.ivRecorded' | 'tr.ivGap' | 'tr.ivTotal'
  | 'tr.tabs' | 'tr.kpis' | 'tr.started' | 'tr.recordedTime' | 'tr.recordedNote' | 'tr.recordedLimit' | 'tr.ivNoSamples' | 'tr.recordedNone' | 'tr.gameTimeNone' | 'tr.durS' | 'tr.durM' | 'tr.durH' | 'tr.durMs' | 'tr.durHm' | 'tr.gapNoSpeed' | 'tr.gapNoCargoDamage' | 'tr.gapExcluded' | 'tr.gapSource' | 'tr.gapUnknown' | 'tr.hmLatest' | 'tr.truckLabel' | 'tr.trailerLabel' | 'tr.trailerN' | 'tr.ivCount' | 'tr.ivNone' | 'tr.ivNoneFirst' | 'tr.ivUnknown' | 'tr.ivBar' | 'tr.ivNote' | 'tr.ivFirstOnly' | 'tr.intervalsMore' | 'tr.allFields' | 'tr.site' | 'tr.siteSaved' | 'tr.siteRevision'
  | 'ev.accepted' | 'ev.refuel' | 'ev.fine' | 'ev.toll' | 'ev.gap' | 'ev.delivered' | 'ev.cancelled' | 'ev.closed' | 'ev.recording'
  | 's.general' | 's.units' | 's.overlay' | 's.plugin' | 's.data' | 's.about'
  | 's.lang' | 's.langD' | 's.theme' | 's.themeD' | 's.autostart' | 's.autostartD' | 's.autostart.active' | 's.autostart.disabled' | 's.autostart.notInstalled' | 's.autostart.notInstalledNote' | 's.autostart.failed' | 's.autostart.saveFailed'
  | 's.close' | 's.closeD' | 's.closeV'
  | 's.u.metric' | 's.u.us' | 's.u.d'
  | 's.gear' | 's.gear.d' | 's.gear.saveFailed'
  | 's.gear.name.automatic' | 's.gear.name.manual' | 's.gear.name.crawler'
  | 's.gear.hint.automatic' | 's.gear.hint.manual.ets2' | 's.gear.hint.manual.ats' | 's.gear.hint.manualFallback'
  | 's.gear.hint.crawler.ets2' | 's.gear.hint.crawler.ats' | 's.gear.hint.reverse'
  | 's.o.show' | 's.o.showD' | 's.o.layout' | 's.o.scale' | 's.o.opacity'
  | 's.o.position' | 's.o.edit' | 's.o.editD' | 's.o.sectionsD'
  | 'l.strip' | 'l.card' | 'l.cluster' | 'l.hud'
  | 'p.everything' | 'p.job' | 'p.driving'
  | 'g.driving' | 'g.fuel' | 'g.job' | 'g.time' | 'g.status'
  | 'sec.speed' | 'sec.gear' | 'sec.rpm' | 'sec.fuel' | 'sec.range' | 'sec.sdk-consumption' | 'sec.cargo' | 'sec.origin'
  | 'sec.destination' | 'sec.distance-driven' | 'sec.distance-remaining' | 'sec.deadline' | 'sec.expected-income' | 'sec.game-time' | 'sec.hard-mode'
  | 'sec.req.v1' | 'sec.req.trip' | 'sec.req.ids' | 'sec.hint'
  | 's.p.d' | 's.p.installed' | 's.p.update' | 's.p.notfound'
  | 's.p.reinstall' | 's.p.open' | 's.p.choose'
  | 's.d.location' | 's.d.size' | 's.d.sizeV' | 's.d.backup' | 's.d.backupV' | 's.d.backupBtn' | 's.d.diag' | 's.d.diagD' | 's.d.diagBtn'
  | 's.a.version' | 's.a.uninstall' | 's.a.uninstallD'
  | 'a.title' | 'a.later' | 'a.tokenD' | 'a.save' | 'a.show'
  | 'a.status' | 'a.dashboard' | 'a.connected' | 'a.queue' | 'a.queueV' | 'a.first' | 'a.firstV'
  | 'a.note' | 'a.offline' | 'a.lastUpload' | 'a.lastUploadV'
  | 'ob.title' | 'ob.step' | 'ob.s1' | 'ob.s2' | 'ob.s3' | 'ob.s4' | 'ob.back' | 'ob.next' | 'ob.finish'
  | 'ob.s1T' | 'ob.s2T' | 'ob.install' | 'ob.s3T' | 'ob.s4T' | 'ob.found' | 'ob.ready'
  | 'st.title' | 'st.noGame' | 'st.noGameT'
  | 'st.plugin' | 'st.pluginT' | 'st.wait' | 'st.waitT'
  | 'st.lost' | 'st.lostT'
  | 'st.version' | 'st.versionT'
  | 'st.rec' | 'st.recT'
  | 'st.noToken' | 'st.noTokenT' | 'st.addToken'
  | 'st.offline' | 'st.firstSync' | 'st.firstSyncT'
  | 'c.done' | 'c.reset' | 'c.close' | 'c.retry'
  | 'act.title' | 'act.sev.info' | 'act.sev.success' | 'act.sev.refused' | 'act.sev.failed'
  | 'act.plugin.manage' | 'act.plugin.chooseFolder' | 'act.plugin.showFile' | 'act.plugin.openFolder' | 'act.plugin.retry' | 'act.diagnostics.export'
  | 'fmt.in' | 'fmt.dur' | 'fmt.min' | 'fmt.day' | 'fmt.date'
  | 'u.kmh' | 'u.mph' | 'u.l' | 'u.gal' | 'u.km' | 'u.mi' | 'u.rpm' | 'u.t' | 'u.lb' | 'u.l100' | 'u.mpg' | 'u.kwh' | 'u.kwh100'
  | 'energy.charge' | 'energy.capacity' | 'energy.used' | 'energy.useNote' | 'energy.increased' | 'energy.unknownIncrease' | 'energy.amount'
  | 'energy.fuelAdded' | 'energy.chargeAdded' | 'energy.added' | 'energy.confirmedAmount' | 'energy.noConfirmedIncrease' | 'energy.refuelHistory'
  | 'energy.refuelRouteUnknown' | 'energy.refuelAnnotationLimit'
  | 'ov.edit' | 'ov.drag' | 'ov.hidden' | 'ov.hiddenT' | 'ov.noSignal' | 'ov.paused'
  | 'hm.status.pass' | 'hm.status.fail' | 'hm.status.unknown' | 'hm.status.lost' | 'hm.state.pass' | 'hm.state.fail' | 'hm.state.unknown' | 'hm.configuredCount' | 'hm.reading' | 'hm.checking' | 'hm.progress' | 'hm.unavailable' | 'hm.source.local' | 'hm.source.cloud' | 'hm.source.fixture' | 'hm.source.unknown' | 'hm.age' | 'hm.detected' | 'hm.required' | 'hm.reason' | 'hm.value.unknown' | 'hm.value.invalid' | 'hm.value.normal' | 'hm.value.simpleDoubles' | 'hm.value.other' | 'hm.required.parking' | 'hm.notice' | 'hm.distinction' | 'hm.evidence' | 'hm.loss' | 'hm.audit' | 'hm.firstLoss' | 'hm.snapshots' | 'hm.notEvaluated' | 'hm.reason.compliant' | 'hm.reason.outside-limit' | 'hm.reason.missing' | 'hm.reason.malformed' | 'hm.reason.conflicting' | 'hm.reason.source-unproven' | 'hm.reason.interrupted' | 'hm.reason.historical' | 'hm.reason.source-changed' | 'hm.reason.parking-unproven'
  | 'hm.shortNotice'
  | 'hm.verify.unverified' | 'hm.verify.verified' | 'hm.check.result' | 'hm.verify.reason.no-game' | 'hm.verify.reason.checking' | 'hm.verify.reason.game-process' | 'hm.verify.reason.game-log'
  | 'hm.verify.reason.profile-selection' | 'hm.verify.reason.profile-files' | 'hm.verify.reason.settings-read' | 'hm.verify.reason.timeout'
  | 'upd.available' | 'upd.availableA' | 'upd.downloading' | 'upd.downloadingA' | 'upd.progressA' | 'upd.installing' | 'upd.restarting' | 'upd.ready'
  | 'upd.refused.GAME_RUNNING' | 'upd.refused.GAME_CHECK_FAILED' | 'upd.refused.BUSY' | 'upd.refused.EXITING' | 'upd.failed'
  | 'upd.failure.OFFLINE' | 'upd.failure.MANIFEST_INVALID' | 'upd.failure.SIGNATURE_INVALID' | 'upd.failure.DOWNLOAD_FAILED'
  | 'upd.failure.HASH_MISMATCH' | 'upd.failure.DISK_FULL' | 'upd.failure.APPLY_FAILED' | 'upd.failure.APPLY_TIMEOUT'
  | 'upd.check' | 'upd.check.pending' | 'upd.check.upToDate' | 'upd.check.available' | 'upd.check.failed' | 'upd.check.unsupported' | 'upd.check.ready' | 'upd.check.rejected'
  | 'ver.line' | 'ver.unknown' | 'ver.dev' | 'ver.staging' | 'ver.stagingA'
  | 'lang.title' | 'lang.en' | 'lang.ru' | 'lang.saveFailed'
  | 'theme.light' | 'theme.dark' | 'theme.system' | 'theme.saveFailed'
  | 'ui.moreAbout' | 's.interface' | 'hm.howChecked' | 'hm.now' | 'hm.required.parkingShort' | 'j.incomeNote'
  | 'hm.currentSettings' | 'hm.conditionsTitle' | 'hm.noticePersisted' | 'hm.noticeParking' | 'hm.noticeSnapshots'
  | 'shell.breadcrumb' | 'shell.status' | 'live.instruments' | 'live.sub' | 'live.sub.connected' | 'live.sub.paused' | 'live.sub.stale' | 'live.sub.waiting' | 'live.sub.partial' | 'live.sub.placeholder' | 'live.placeholder' | 'live.partialTitle'
  | 'live.noJobHint' | 'live.staleReason'
  | 's.nav' | 's.general.sub' | 's.plugin.sub' | 's.data.sub' | 's.units.note' | 's.gear.example' | 'np.enabledD' | 's.data.sourceD' | 's.data.state' | 's.data.bundle'
  | 's.about.updates' | 's.about.font' | 's.about.license';

export type TranslationDictionary = Readonly<Record<I18nKey, string>>;
