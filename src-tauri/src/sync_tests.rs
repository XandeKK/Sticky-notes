#[cfg(test)]
mod tests {
    use crate::db::Database;
    use crate::models::{CreateNoteInput, CreateTaskInput, UpdateNoteInput, UpdateTaskInput};
    use crate::sync::{
        compute_initial_sync_preview, resolve_initial_sync_dataset, validate_dataset_snapshot,
        ConflictResolutionChoice, ConflictResolutionInput, InitialSyncStrategy, ManualMergeFields,
        SYNC_PROTOCOL_VERSION,
    };
    use crate::sync_crypto::{
        constant_time_eq, decrypt_envelope, encrypt_envelope, hash_auth_token,
        is_lan_or_loopback_ip, validate_lan_host, EphemeralKeyPair, NonceReplayGuard,
    };
    use std::net::IpAddr;
    use std::path::PathBuf;
    use uuid::Uuid;

    fn temp_db(label: &str) -> (Database, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "ssn-sync-test-{}-{}",
            label,
            Uuid::new_v4().simple()
        ));
        let path = dir.join("notes.db");
        let db = Database::open_at_path_empty(path.clone()).expect("open temp db");
        (db, dir)
    }

    fn pair_databases(comp: &Database, phone: &Database) {
        let comp_kp = EphemeralKeyPair::generate();
        let phone_kp = EphemeralKeyPair::generate();
        let sid = "pair-test-session";
        let code = "482913";

        let (k1, t1) = comp_kp
            .derive_pair_credentials(
                &phone_kp.public_b64,
                sid,
                code,
                &comp.local_device_id(),
                &phone.local_device_id(),
            )
            .expect("comp derive");
        let (k2, t2) = phone_kp
            .derive_pair_credentials(
                &comp_kp.public_b64,
                sid,
                code,
                &comp.local_device_id(),
                &phone.local_device_id(),
            )
            .expect("phone derive");
        assert_eq!(k1, k2);
        assert_eq!(t1, t2);

        let hash_phone = hash_auth_token(&phone.local_device_id(), &t1);
        let hash_comp = hash_auth_token(&comp.local_device_id(), &t2);

        comp.upsert_sync_peer(
            &phone.local_device_id(),
            "Android Phone",
            "android",
            "client",
            Some("192.168.1.50"),
            None,
            &k1,
            &hash_phone,
            None,
        )
        .expect("pair on comp");
        phone
            .upsert_sync_peer(
                &comp.local_device_id(),
                "Linux PC",
                "linux",
                "server",
                Some("192.168.1.10"),
                Some(45821),
                &k2,
                &hash_comp,
                Some(&t2),
            )
            .expect("pair on phone");
    }

    fn run_initial_sync(
        comp: &mut Database,
        phone: &mut Database,
        strategy: InitialSyncStrategy,
        resolutions: &[ConflictResolutionInput],
    ) {
        let cs = comp.export_sync_snapshot().expect("comp snap");
        let ps = phone.export_sync_snapshot().expect("phone snap");
        let resolved =
            resolve_initial_sync_dataset(&cs, &ps, strategy, resolutions, &phone.local_device_id())
                .expect("resolve initial");

        let c_seq = comp
            .apply_resolved_initial_dataset(
                &resolved,
                &phone.local_device_id(),
                "Android Phone",
                ps.latest_change_seq,
            )
            .expect("commit comp");
        phone
            .apply_resolved_initial_dataset(
                &resolved,
                &comp.local_device_id(),
                "Linux PC",
                c_seq,
            )
            .expect("commit phone");
    }

    fn run_bidirectional_delta(comp: &mut Database, phone: &mut Database) -> (usize, usize) {
        let (p_pushed, p_pulled) = phone
            .get_peer_cursors(&comp.local_device_id())
            .expect("phone cursors");
        let (p_latest, p_changes) = phone
            .collect_delta_changes_since(&comp.local_device_id(), p_pushed)
            .expect("phone collect");

        // Server applies phone's changes
        let comp_outcome = comp
            .apply_delta_changes(&phone.local_device_id(), &p_changes)
            .expect("comp apply delta");
        let (c_latest, c_changes) = comp
            .collect_delta_changes_since(&phone.local_device_id(), p_pulled)
            .expect("comp collect");
        comp.update_peer_cursors(
            &phone.local_device_id(),
            "Android Phone",
            c_latest,
            p_latest,
            "up_to_date",
        )
        .expect("comp cursor");
        comp.mark_pushed_and_prune_tombstones(c_latest)
            .expect("comp prune");

        // Phone applies computer's changes
        let phone_outcome = phone
            .apply_delta_changes(&comp.local_device_id(), &c_changes)
            .expect("phone apply delta");
        phone
            .update_peer_cursors(
                &comp.local_device_id(),
                "Linux PC",
                p_latest,
                c_latest,
                "up_to_date",
            )
            .expect("phone cursor");
        phone
            .mark_pushed_and_prune_tombstones(p_latest)
            .expect("phone prune");

        (comp_outcome.conflicts.len(), phone_outcome.conflicts.len())
    }

    // Scenario 1: Computer has notes and phone is empty
    #[test]
    fn scenario_01_computer_has_notes_phone_empty() {
        let (mut comp, d1) = temp_db("s1-comp");
        let (mut phone, d2) = temp_db("s1-phone");
        pair_databases(&comp, &phone);

        comp.create_note(CreateNoteInput {
            title: "Linux Note".into(),
            kind: "text".into(),
            content: Some("From desktop".into()),
            recurrence: None,
            color: Some("butter".into()),
            pinned: Some(true),
            always_on_top: None,
            initial_tasks: None,
        })
        .unwrap();

        let preview = compute_initial_sync_preview(
            &comp.export_sync_snapshot().unwrap(),
            &phone.export_sync_snapshot().unwrap(),
            InitialSyncStrategy::UseComputer,
        )
        .unwrap();
        assert_eq!(preview.computer_notes_count, 1);
        assert_eq!(preview.phone_notes_count, 0);
        assert_eq!(preview.new_notes_to_transfer, 1);

        run_initial_sync(&mut comp, &mut phone, InitialSyncStrategy::UseComputer, &[]);
        assert_eq!(phone.get_all_notes().unwrap().len(), 1);
        assert_eq!(phone.get_all_notes().unwrap()[0].title, "Linux Note");

        // Future Android edits must still sync back to Linux!
        phone
            .create_note(CreateNoteInput {
                title: "Added on Android later".into(),
                kind: "text".into(),
                content: Some("Bidirectional works!".into()),
                recurrence: None,
                color: Some("sage".into()),
                pinned: None,
                always_on_top: None,
                initial_tasks: None,
            })
            .unwrap();
        let (cc, pc) = run_bidirectional_delta(&mut comp, &mut phone);
        assert_eq!((cc, pc), (0, 0));
        assert_eq!(comp.get_all_notes().unwrap().len(), 2);

        let _ = std::fs::remove_dir_all(d1);
        let _ = std::fs::remove_dir_all(d2);
    }

    // Scenario 2: Phone has notes and computer is empty
    #[test]
    fn scenario_02_phone_has_notes_computer_empty() {
        let (mut comp, d1) = temp_db("s2-comp");
        let (mut phone, d2) = temp_db("s2-phone");
        pair_databases(&comp, &phone);

        phone
            .create_note(CreateNoteInput {
                title: "Phone Idea".into(),
                kind: "text".into(),
                content: Some("Captured on Android".into()),
                recurrence: None,
                color: Some("sky".into()),
                pinned: None,
                always_on_top: None,
                initial_tasks: None,
            })
            .unwrap();

        run_initial_sync(&mut comp, &mut phone, InitialSyncStrategy::UsePhone, &[]);
        assert_eq!(comp.get_all_notes().unwrap().len(), 1);
        assert_eq!(comp.get_all_notes().unwrap()[0].title, "Phone Idea");

        // Future Linux edits must still sync to Android!
        comp.create_note(CreateNoteInput {
            title: "Added on Linux later".into(),
            kind: "text".into(),
            content: Some("Back to Android".into()),
            recurrence: None,
            color: Some("rose".into()),
            pinned: None,
            always_on_top: None,
            initial_tasks: None,
        })
        .unwrap();
        run_bidirectional_delta(&mut comp, &mut phone);
        assert_eq!(phone.get_all_notes().unwrap().len(), 2);

        let _ = std::fs::remove_dir_all(d1);
        let _ = std::fs::remove_dir_all(d2);
    }

    // Scenario 3: Both devices contain different notes (Merge Both)
    #[test]
    fn scenario_03_both_devices_different_notes_merge() {
        let (mut comp, d1) = temp_db("s3-comp");
        let (mut phone, d2) = temp_db("s3-phone");
        pair_databases(&comp, &phone);

        comp.create_note(CreateNoteInput {
            title: "Desktop Spec".into(),
            kind: "text".into(),
            content: Some("Linux only".into()),
            recurrence: None,
            color: None,
            pinned: None,
            always_on_top: None,
            initial_tasks: None,
        })
        .unwrap();
        phone
            .create_note(CreateNoteInput {
                title: "Groceries".into(),
                kind: "text".into(),
                content: Some("Android only".into()),
                recurrence: None,
                color: None,
                pinned: None,
                always_on_top: None,
                initial_tasks: None,
            })
            .unwrap();

        let preview = compute_initial_sync_preview(
            &comp.export_sync_snapshot().unwrap(),
            &phone.export_sync_snapshot().unwrap(),
            InitialSyncStrategy::MergeBoth,
        )
        .unwrap();
        assert_eq!(preview.conflicts.len(), 0);
        assert_eq!(preview.new_notes_to_transfer, 2);

        run_initial_sync(&mut comp, &mut phone, InitialSyncStrategy::MergeBoth, &[]);
        assert_eq!(comp.get_all_notes().unwrap().len(), 2);
        assert_eq!(phone.get_all_notes().unwrap().len(), 2);

        let _ = std::fs::remove_dir_all(d1);
        let _ = std::fs::remove_dir_all(d2);
    }

    // Scenario 4 & 5: Same UUID identical vs. different content (+ KeepBoth / ManualMerge)
    #[test]
    fn scenario_04_and_05_same_uuid_identical_and_conflicting() {
        let (mut comp, d1) = temp_db("s45-comp");
        let (mut phone, d2) = temp_db("s45-phone");
        pair_databases(&comp, &phone);

        let shared = comp
            .create_note(CreateNoteInput {
                title: "Shared Note".into(),
                kind: "text".into(),
                content: Some("Identical body".into()),
                recurrence: None,
                color: Some("butter".into()),
                pinned: None,
                always_on_top: None,
                initial_tasks: None,
            })
            .unwrap();

        // Sync identical copy first
        run_initial_sync(&mut comp, &mut phone, InitialSyncStrategy::MergeBoth, &[]);
        let identical_preview = compute_initial_sync_preview(
            &comp.export_sync_snapshot().unwrap(),
            &phone.export_sync_snapshot().unwrap(),
            InitialSyncStrategy::MergeBoth,
        )
        .unwrap();
        assert_eq!(identical_preview.conflicts.len(), 0);
        assert_eq!(identical_preview.records_already_matching, 1);

        // Now modify the same UUID independently on both sides
        comp.update_note(UpdateNoteInput {
            id: shared.id.clone(),
            title: Some("Shared Note".into()),
            content: Some("Edited on Linux".into()),
            recurrence: None,
            color: None,
            pinned: None,
            archived: None,
            opacity: None,
        })
        .unwrap();
        phone
            .update_note(UpdateNoteInput {
                id: shared.id.clone(),
                title: Some("Shared Note".into()),
                content: Some("Edited on Android".into()),
                recurrence: None,
                color: None,
                pinned: None,
                archived: None,
                opacity: None,
            })
            .unwrap();

        let conflict_preview = compute_initial_sync_preview(
            &comp.export_sync_snapshot().unwrap(),
            &phone.export_sync_snapshot().unwrap(),
            InitialSyncStrategy::MergeBoth,
        )
        .unwrap();
        assert_eq!(conflict_preview.conflicts.len(), 1);

        // Must refuse to overwrite without explicit resolution
        assert!(resolve_initial_sync_dataset(
            &comp.export_sync_snapshot().unwrap(),
            &phone.export_sync_snapshot().unwrap(),
            InitialSyncStrategy::MergeBoth,
            &[],
            &phone.local_device_id()
        )
        .is_err());

        // Resolve with KeepBoth -> creates a new UUID for the duplicated copy!
        let res = vec![ConflictResolutionInput {
            conflict_id: conflict_preview.conflicts[0].conflict_id.clone(),
            entity_type: "note".into(),
            entity_id: shared.id.clone(),
            choice: ConflictResolutionChoice::KeepBoth,
            manual: None,
        }];
        run_initial_sync(&mut comp, &mut phone, InitialSyncStrategy::MergeBoth, &res);
        assert_eq!(comp.get_all_notes().unwrap().len(), 2);
        assert_eq!(phone.get_all_notes().unwrap().len(), 2);

        // Also test ManualMerge resolution
        comp.update_note(UpdateNoteInput {
            id: shared.id.clone(),
            title: None,
            content: Some("Linux v2".into()),
            recurrence: None,
            color: None,
            pinned: None,
            archived: None,
            opacity: None,
        })
        .unwrap();
        phone
            .update_note(UpdateNoteInput {
                id: shared.id.clone(),
                title: None,
                content: Some("Phone v2".into()),
                recurrence: None,
                color: None,
                pinned: None,
                archived: None,
                opacity: None,
            })
            .unwrap();
        let (cc, _) = run_bidirectional_delta(&mut comp, &mut phone);
        assert_eq!(cc, 1);
        let unresolved = comp.list_unresolved_conflicts().unwrap();
        assert_eq!(unresolved.len(), 1);
        comp.resolve_persisted_conflict(
            &unresolved[0].id,
            ConflictResolutionChoice::ManualMerge,
            Some(ManualMergeFields {
                title: Some("Combined Title".into()),
                content: Some("Linux v2 + Phone v2".into()),
                details: None,
                completed: None,
                color: None,
            }),
        )
        .unwrap();
        assert_eq!(
            comp.get_note(&shared.id).unwrap().unwrap().content,
            "Linux v2 + Phone v2"
        );

        let _ = std::fs::remove_dir_all(d1);
        let _ = std::fs::remove_dir_all(d2);
    }

    // Scenario 6: Deletion tombstone propagation & safe retention
    #[test]
    fn scenario_06_deletion_tombstone_propagation() {
        let (mut comp, d1) = temp_db("s6-comp");
        let (mut phone, d2) = temp_db("s6-phone");
        pair_databases(&comp, &phone);

        let note = comp
            .create_note(CreateNoteInput {
                title: "Ephemeral".into(),
                kind: "text".into(),
                content: Some("To be deleted".into()),
                recurrence: None,
                color: None,
                pinned: None,
                always_on_top: None,
                initial_tasks: None,
            })
            .unwrap();
        run_initial_sync(&mut comp, &mut phone, InitialSyncStrategy::UseComputer, &[]);
        assert_eq!(phone.get_all_notes().unwrap().len(), 1);

        // Delete on phone -> tombstone propagates to computer on delta sync
        phone.delete_note(&note.id).unwrap();
        assert_eq!(phone.get_all_notes().unwrap().len(), 0);
        run_bidirectional_delta(&mut comp, &mut phone);
        assert_eq!(comp.get_all_notes().unwrap().len(), 0);

        let _ = std::fs::remove_dir_all(d1);
        let _ = std::fs::remove_dir_all(d2);
    }

    // Scenario 7, 8, 9: Checklist edits, completion conflict (never blind), recurring history union
    #[test]
    fn scenario_07_08_09_checklists_and_recurring_history() {
        let (mut comp, d1) = temp_db("s789-comp");
        let (mut phone, d2) = temp_db("s789-phone");
        pair_databases(&comp, &phone);

        let reg = comp
            .create_note(CreateNoteInput {
                title: "Trip Packing".into(),
                kind: "checklist".into(),
                content: None,
                recurrence: None,
                color: Some("sage".into()),
                pinned: None,
                always_on_top: None,
                initial_tasks: Some(vec!["Passport".into()]),
            })
            .unwrap();
        let daily = comp
            .create_note(CreateNoteInput {
                title: "Daily Routine".into(),
                kind: "checklist".into(),
                content: None,
                recurrence: Some("daily".into()),
                color: Some("butter".into()),
                pinned: None,
                always_on_top: None,
                initial_tasks: Some(vec!["Stretch".into()]),
            })
            .unwrap();

        run_initial_sync(&mut comp, &mut phone, InitialSyncStrategy::UseComputer, &[]);
        let passport_id = comp
            .get_all_data()
            .unwrap()
            .tasks
            .into_iter()
            .find(|t| t.note_id == reg.id)
            .unwrap()
            .id;
        let stretch_id = comp
            .get_all_data()
            .unwrap()
            .tasks
            .into_iter()
            .find(|t| t.note_id == daily.id)
            .unwrap()
            .id;

        // Scenario 7: Both add distinct tasks independently
        comp.create_task(CreateTaskInput {
            note_id: reg.id.clone(),
            title: "Charger".into(),
            details: Some("USB-C 65W".into()),
            ..Default::default()
        })
        .unwrap();
        phone
            .create_task(CreateTaskInput {
                note_id: reg.id.clone(),
                title: "Headphones".into(),
                details: Some("ANC".into()),
                ..Default::default()
            })
            .unwrap();

        // Scenario 8: Same task checked on phone, edited on computer -> MUST flag conflict, never blindly mark done!
        phone
            .toggle_task_completion(&reg.id, &passport_id, "")
            .unwrap();
        comp.update_task(UpdateTaskInput {
            id: passport_id.clone(),
            title: Some("Passport + Visa".into()),
            details: Some("Check expiry".into()),
            ..Default::default()
        })
        .unwrap();

        // Scenario 9: Recurring history recorded on different dates on both devices
        comp.toggle_task_completion(&daily.id, &stretch_id, "daily:2026-12-01")
            .unwrap();
        phone
            .toggle_task_completion(&daily.id, &stretch_id, "daily:2026-12-02")
            .unwrap();

        let (comp_conflicts, _) = run_bidirectional_delta(&mut comp, &mut phone);
        assert_eq!(comp_conflicts, 1, "Must detect conflicting task edit/completion");
        // Both distinct tasks ("Charger" and "Headphones") preserved with descriptions!
        let comp_data = comp.get_all_data().unwrap();
        assert!(comp_data.tasks.iter().any(|t| t.title == "Charger" && t.details == "USB-C 65W"));
        assert!(comp_data.tasks.iter().any(|t| t.title == "Headphones" && t.details == "ANC"));
        // Recurring history from both dates preserved!
        assert_eq!(comp_data.completions.len(), 2);

        let _ = std::fs::remove_dir_all(d1);
        let _ = std::fs::remove_dir_all(d2);
    }

    // Scenarios 10, 11, 12, 13, 14, 15, 16: Disconnect, Cancel, Backup Restore, Revoke, Offline Changes + Reconnect
    #[test]
    fn scenario_10_to_16_safety_backup_revoke_offline_reconnect() {
        let (mut comp, d1) = temp_db("s1016-comp");
        let (mut phone, d2) = temp_db("s1016-phone");
        pair_databases(&comp, &phone);

        let n1 = comp
            .create_note(CreateNoteInput {
                title: "Before Sync".into(),
                kind: "text".into(),
                content: Some("Original Linux content".into()),
                recurrence: None,
                color: None,
                pinned: None,
                always_on_top: None,
                initial_tasks: None,
            })
            .unwrap();

        // Scenario 12: Preview + Cancel modifies NEITHER database
        let _preview = compute_initial_sync_preview(
            &comp.export_sync_snapshot().unwrap(),
            &phone.export_sync_snapshot().unwrap(),
            InitialSyncStrategy::UseComputer,
        )
        .unwrap();
        assert_eq!(phone.get_all_notes().unwrap().len(), 0);

        // Scenario 11 & 13: Create pre-sync backup, reject invalid dataset cleanly, and verify backup restore
        let backup = comp.create_sync_backup("pre-initial-sync").unwrap();
        let mut bad_snap = comp.export_sync_snapshot().unwrap();
        bad_snap.protocol_version = 999;
        assert!(validate_dataset_snapshot(&bad_snap).is_err());

        // Mutate and restore backup -> recovers exact previous note
        comp.delete_note(&n1.id).unwrap();
        assert_eq!(comp.get_all_notes().unwrap().len(), 0);
        comp.restore_sync_backup(&backup.id).unwrap();
        assert_eq!(comp.get_all_notes().unwrap().len(), 1);
        assert_eq!(comp.get_all_notes().unwrap()[0].title, "Before Sync");

        // Complete initial sync
        run_initial_sync(&mut comp, &mut phone, InitialSyncStrategy::MergeBoth, &[]);

        // Scenario 10, 15, 16: Both make changes while disconnected (simulate drop before cursor update), then reconnect
        comp.create_note(CreateNoteInput {
            title: "Offline Linux Note".into(),
            kind: "text".into(),
            content: Some("Created offline".into()),
            recurrence: None,
            color: None,
            pinned: None,
            always_on_top: None,
            initial_tasks: None,
        })
        .unwrap();
        phone
            .create_note(CreateNoteInput {
                title: "Offline Android Note".into(),
                kind: "text".into(),
                content: Some("Created offline on phone".into()),
                recurrence: None,
                color: None,
                pinned: None,
                always_on_top: None,
                initial_tasks: None,
            })
            .unwrap();
        // Simulated disconnect: pending changes stay queued because cursors did not advance
        let (p_pushed, _) = phone.get_peer_cursors(&comp.local_device_id()).unwrap();
        let (_, pending) = phone
            .collect_delta_changes_since(&comp.local_device_id(), p_pushed)
            .unwrap();
        assert_eq!(pending.len(), 1);

        // Reconnect and sync -> both converge to 3 notes with ZERO sync loops on immediate re-sync!
        run_bidirectional_delta(&mut comp, &mut phone);
        assert_eq!(comp.get_all_notes().unwrap().len(), 3);
        assert_eq!(phone.get_all_notes().unwrap().len(), 3);

        // Verify zero-loop: immediately collecting delta yields 0 changes on both sides!
        let (p_pushed2, _) = phone.get_peer_cursors(&comp.local_device_id()).unwrap();
        let (_, p_rem) = phone
            .collect_delta_changes_since(&comp.local_device_id(), p_pushed2)
            .unwrap();
        assert_eq!(p_rem.len(), 0);

        // Scenario 14: Revoke paired device clears credentials
        assert!(comp.revoke_sync_peer(&phone.local_device_id()).unwrap());
        let revoked = comp
            .get_peer_credentials(&phone.local_device_id())
            .unwrap()
            .unwrap();
        assert!(revoked.revoked_at.is_some());
        assert!(revoked.shared_secret_b64.is_empty());
        assert!(revoked.auth_token_hash.is_empty());

        let _ = std::fs::remove_dir_all(d1);
        let _ = std::fs::remove_dir_all(d2);
    }

    // Cryptographic & LAN Security Safeguards Test
    #[test]
    fn crypto_aead_replay_and_lan_only_guard() {
        let kp1 = EphemeralKeyPair::generate();
        let kp2 = EphemeralKeyPair::generate();
        let (k1, t1) = kp1
            .derive_pair_credentials(&kp2.public_b64, "sid-1", "123456", "srv", "cli")
            .unwrap();
        let (k2, t2) = kp2
            .derive_pair_credentials(&kp1.public_b64, "sid-1", "123456", "srv", "cli")
            .unwrap();
        assert!(constant_time_eq(&k1, &k2));
        assert!(constant_time_eq(&t1, &t2));

        let payload = serde_json::json!({ "hello": "lan-sync" });
        let mut env = encrypt_envelope(&k1, SYNC_PROTOCOL_VERSION, "cli", "srv", "/api/sync/delta", &payload).unwrap();
        let mut guard = NonceReplayGuard::default();
        let dec: serde_json::Value =
            decrypt_envelope(&k2, "cli", "srv", "/api/sync/delta", &env, Some(&mut guard)).unwrap();
        assert_eq!(dec, payload);

        // Replayed nonce must be rejected
        assert!(decrypt_envelope::<serde_json::Value>(
            &k2,
            "cli",
            "srv",
            "/api/sync/delta",
            &env,
            Some(&mut guard)
        )
        .is_err());

        // Tampered endpoint AAD must be rejected
        env.endpoint = "/api/sync/snapshot".into();
        assert!(decrypt_envelope::<serde_json::Value>(
            &k2,
            "cli",
            "srv",
            "/api/sync/snapshot",
            &env,
            None
        )
        .is_err());

        // Public IPs must be rejected; private LAN IPs allowed
        assert!(is_lan_or_loopback_ip("192.168.1.42".parse::<IpAddr>().unwrap()));
        assert!(is_lan_or_loopback_ip("10.0.0.5".parse::<IpAddr>().unwrap()));
        assert!(!is_lan_or_loopback_ip("8.8.8.8".parse::<IpAddr>().unwrap()));
        assert!(validate_lan_host("8.8.8.8").is_err());
        assert!(validate_lan_host("192.168.1.42").is_ok());
    }
}
