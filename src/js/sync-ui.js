/**
 * Shared Synchronization UI Helpers (Linux Desktop Manager + Android Mobile).
 *
 * Security notes:
 * - All user-controlled strings are escaped via `escapeHtml`.
 * - Backend-generated QR SVGs are parsed through DOMParser('image/svg+xml')
 *   and rebuilt strictly with allowlisted SVG primitives (<svg>, <rect>, <path>).
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatSyncTimestamp(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function syncStatusTone(state) {
  switch (state) {
    case 'up_to_date':
      return 'ok';
    case 'paired':
    case 'connecting':
    case 'waiting_authorization':
    case 'preparing_initial':
    case 'waiting_confirmation':
    case 'synchronizing':
      return 'active';
    case 'resolving_conflicts':
      return 'warn';
    case 'failed':
      return 'error';
    default:
      return 'muted';
  }
}

export function shortMobileSyncLabel(status) {
  if (!status) return 'Offline';
  switch (status.state) {
    case 'up_to_date':
      return 'Synced';
    case 'synchronizing':
    case 'preparing_initial':
      return 'Syncing';
    case 'resolving_conflicts':
      return `${status.conflictCount || 1} Conflict`;
    case 'paired':
    case 'waiting_confirmation':
      return 'Setup';
    case 'waiting_authorization':
      return 'Approve';
    case 'connecting':
      return 'Linking';
    case 'failed':
      return 'Sync Err';
    default:
      return 'Local';
  }
}

/**
 * Parses a QR payload pasted from Linux Desktop (JSON or `smartstickynotes://pair?...`).
 */
export function parsePairingQrPayload(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      if (obj.host && obj.code) {
        return {
          host: String(obj.host).trim(),
          port: Number(obj.port || 45821),
          code: String(obj.code).trim(),
          sessionId: obj.sessionId ? String(obj.sessionId).trim() : null,
        };
      }
    } catch {
      return null;
    }
  }

  if (text.toLowerCase().startsWith('smartstickynotes://')) {
    try {
      const u = new URL(text);
      const host = u.searchParams.get('host');
      const code = u.searchParams.get('code');
      if (host && code) {
        return {
          host: host.trim(),
          port: Number(u.searchParams.get('port') || 45821),
          code: code.trim(),
          sessionId: u.searchParams.get('session') || null,
        };
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Safely renders a locally generated QR SVG string into a container element
 * without injecting arbitrary HTML or scriptable SVG nodes.
 */
export function mountSafeQrSvg(container, svgText) {
  if (!container) return;
  container.replaceChildren();
  if (!svgText || typeof svgText !== 'string') return;

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgText, 'image/svg+xml');
    const srcSvg = doc.documentElement;
    if (!srcSvg || srcSvg.tagName.toLowerCase() !== 'svg') return;

    const svgNS = 'http://www.w3.org/2000/svg';
    const cleanSvg = document.createElementNS(svgNS, 'svg');
    const viewBox = srcSvg.getAttribute('viewBox') || '0 0 220 220';
    cleanSvg.setAttribute('viewBox', viewBox);
    cleanSvg.setAttribute('width', '196');
    cleanSvg.setAttribute('height', '196');
    cleanSvg.setAttribute('role', 'img');
    cleanSvg.setAttribute('aria-label', 'LAN Pairing QR Code');

    const allowTags = new Set(['rect', 'path']);
    const allowAttrs = new Set(['x', 'y', 'width', 'height', 'd', 'fill', 'shape-rendering']);

    for (const child of Array.from(srcSvg.children)) {
      const tag = child.tagName.toLowerCase();
      if (!allowTags.has(tag)) continue;
      const cleanEl = document.createElementNS(svgNS, tag);
      for (const attr of Array.from(child.attributes)) {
        if (allowAttrs.has(attr.name)) {
          cleanEl.setAttribute(attr.name, attr.value);
        }
      }
      cleanSvg.appendChild(cleanEl);
    }
    container.appendChild(cleanSvg);
  } catch {
    const fallback = document.createElement('div');
    fallback.className = 'sync-muted-note';
    fallback.textContent = 'Use the 6-digit code and IP address below to pair.';
    container.appendChild(fallback);
  }
}

function renderVersionCard(label, version, deletedAt, entityType) {
  if (!version) {
    return `
      <div class="sync-ver-card deleted">
        <div class="sync-ver-head">${escapeHtml(label)}</div>
        <div class="sync-ver-body">Deleted${deletedAt ? ` on ${escapeHtml(formatSyncTimestamp(deletedAt))}` : ''}</div>
      </div>
    `;
  }
  if (entityType === 'task') {
    const statusText = version.completed ? 'Completed' : 'Pending';
    return `
      <div class="sync-ver-card">
        <div class="sync-ver-head">${escapeHtml(label)} · <strong>${statusText}</strong></div>
        <div class="sync-ver-title">${escapeHtml(version.title || '')}</div>
        ${version.details ? `<div class="sync-ver-body">${escapeHtml(version.details)}</div>` : ''}
      </div>
    `;
  }
  const snippet = (version.content || '').slice(0, 180);
  return `
    <div class="sync-ver-card">
      <div class="sync-ver-head">${escapeHtml(label)}${version.updatedAt ? ` · ${escapeHtml(formatSyncTimestamp(version.updatedAt))}` : ''}</div>
      <div class="sync-ver-title">${escapeHtml(version.title || 'Untitled')}</div>
      ${snippet ? `<div class="sync-ver-body">${escapeHtml(snippet)}${(version.content || '').length > 180 ? '...' : ''}</div>` : `<div class="sync-ver-body">(Checklist / empty text)</div>`}
    </div>
  `;
}

/**
 * Renders the Initial Synchronization Wizard body (Steps: 'choose' | 'preview').
 */
export function renderInitialWizardHtml(wizardState, { isMobile = false } = {}) {
  const btnPrimary = isMobile ? 'm-btn m-btn-primary' : 'btn btn-primary';
  const btnSecondary = isMobile ? 'm-btn m-btn-secondary' : 'btn btn-secondary';

  if (wizardState.loading) {
    return `
      <div class="sync-wizard-loading">
        <div class="sync-wizard-step-title">${escapeHtml(wizardState.loadingMessage || 'Preparing synchronization...')}</div>
        <div class="sync-muted-note">No data has been modified yet.</div>
      </div>
    `;
  }

  if (wizardState.step === 'choose') {
    const selected = wizardState.strategy || 'merge_both';
    const options = [
      {
        id: 'use_computer',
        title: 'Option A — Use Computer Data',
        badge: 'Replace phone',
        desc: 'Computer is the source of truth. Replaces phone notes, checklists, items, and history after creating a recoverable backup. Device settings are preserved.',
      },
      {
        id: 'use_phone',
        title: 'Option B — Use Phone Data',
        badge: 'Replace computer',
        desc: 'Phone is the source of truth. Replaces computer notes, checklists, items, and history after creating a recoverable backup. Desktop sidebar & window settings are preserved.',
      },
      {
        id: 'merge_both',
        title: 'Option C — Merge Both Devices',
        badge: 'Recommended',
        desc: 'Combines records by stable UUID, keeps unique notes/checklists from both devices, preserves recurring history, respects deletions, and lets you resolve any conflicts before saving.',
      },
    ];

    return `
      <div class="sync-wizard-section">
        <div class="sync-wizard-intro">
          Paired with <strong>${escapeHtml(wizardState.peerName || 'Computer')}</strong>. Choose how to perform the first synchronization. After this completes, future changes sync automatically in both directions.
        </div>

        ${wizardState.error ? `<div class="sync-alert error">${escapeHtml(wizardState.error)}</div>` : ''}

        <div class="sync-strategy-list">
          ${options
            .map(
              (opt) => `
            <label class="sync-strategy-card ${selected === opt.id ? 'selected' : ''}">
              <input
                type="radio"
                name="initial-sync-strategy"
                value="${opt.id}"
                ${selected === opt.id ? 'checked' : ''}
              />
              <div class="sync-strategy-body">
                <div class="sync-strategy-head">
                  <span class="sync-strategy-title">${escapeHtml(opt.title)}</span>
                  <span class="sync-strategy-tag ${opt.id === 'merge_both' ? 'recommended' : ''}">${escapeHtml(opt.badge)}</span>
                </div>
                <div class="sync-strategy-desc">${escapeHtml(opt.desc)}</div>
              </div>
            </label>
          `
            )
            .join('')}
        </div>

        <div class="sync-wizard-actions">
          <button type="button" class="${btnSecondary}" data-wizard-action="cancel">Cancel</button>
          <button type="button" class="${btnPrimary}" data-wizard-action="preview">Preview Changes</button>
        </div>
      </div>
    `;
  }

  // Step 2: Read-Only Preview + Optional Conflict Resolution
  const p = wizardState.preview;
  if (!p) return '';
  const strategyNames = {
    use_computer: 'Use Computer Data',
    use_phone: 'Use Phone Data',
    merge_both: 'Merge Both Devices',
  };
  const conflicts = p.conflicts || [];
  const allResolved = conflicts.every((c) => Boolean(wizardState.resolutions[c.conflictId]?.choice));

  return `
    <div class="sync-wizard-section">
      <div class="sync-wizard-intro">
        <strong>Read-Only Preview</strong> — Strategy: <strong>${escapeHtml(strategyNames[p.strategy] || p.strategy)}</strong>. Neither database has been modified yet.
      </div>

      ${wizardState.error ? `<div class="sync-alert error">${escapeHtml(wizardState.error)}</div>` : ''}

      ${(p.warnings || [])
        .map((w) => `<div class="sync-alert warn">${escapeHtml(w)}</div>`)
        .join('')}

      <div class="sync-preview-grid">
        <div class="sync-preview-box">
          <div class="sync-preview-box-title">Computer (${escapeHtml(p.computerDeviceName)})</div>
          <div class="sync-preview-stat tabular">${p.computerNotesCount} notes · ${p.computerChecklistsCount} checklists</div>
          <div class="sync-preview-stat tabular">${p.computerTasksCount} items · ${p.computerCompletionsCount} history entries</div>
        </div>
        <div class="sync-preview-box">
          <div class="sync-preview-box-title">Phone (${escapeHtml(p.phoneDeviceName)})</div>
          <div class="sync-preview-stat tabular">${p.phoneNotesCount} notes · ${p.phoneChecklistsCount} checklists</div>
          <div class="sync-preview-stat tabular">${p.phoneTasksCount} items · ${p.phoneCompletionsCount} history entries</div>
        </div>
      </div>

      <div class="sync-preview-summary">
        <div class="sync-kv"><span>New from computer</span><strong class="tabular">${p.newNotesFromComputer} notes, ${p.newChecklistsFromComputer} checklists, ${p.newTasksFromComputer} items</strong></div>
        <div class="sync-kv"><span>New from phone</span><strong class="tabular">${p.newNotesFromPhone} notes, ${p.newChecklistsFromPhone} checklists, ${p.newTasksFromPhone} items</strong></div>
        <div class="sync-kv"><span>Records to update</span><strong class="tabular">${p.notesToUpdate} notes, ${p.checklistsToUpdate} checklists</strong></div>
        <div class="sync-kv"><span>Recurring history to transfer</span><strong class="tabular">${p.newCompletionsCount}</strong></div>
        <div class="sync-kv"><span>Already matching</span><strong class="tabular">${p.alreadyMatchingRecords}</strong></div>
        <div class="sync-kv"><span>Deletion tombstones affected</span><strong class="tabular">${p.tombstoneAffectedCount}</strong></div>
        <div class="sync-kv"><span>Detected conflicts</span><strong class="tabular ${conflicts.length ? 'sync-text-warn' : ''}">${conflicts.length}</strong></div>
      </div>

      ${
        conflicts.length > 0
          ? `
        <div class="sync-conflicts-block">
          <div class="sync-conflicts-title">Resolve ${conflicts.length} Conflict(s) Before Confirming</div>
          <div class="sync-muted-note">Conflicting edits are never overwritten automatically. Pick a resolution for every item below.</div>
          ${conflicts
            .map((c) => {
              const sel = wizardState.resolutions[c.conflictId] || {};
              const isManual = sel.choice === 'manual_merge';
              const manualTitle =
                sel.manual?.title ?? c.computerVersion?.title ?? c.phoneVersion?.title ?? '';
              const manualContent =
                sel.manual?.content ??
                `${c.computerVersion?.content || ''}\n---\n${c.phoneVersion?.content || ''}`.trim();
              const manualDetails =
                sel.manual?.details ?? c.computerVersion?.details ?? c.phoneVersion?.details ?? '';
              const manualCompleted =
                sel.manual?.completed ?? Boolean(c.computerVersion?.completed);

              return `
                <div class="sync-conflict-card" data-conflict-id="${escapeHtml(c.conflictId)}">
                  <div class="sync-conflict-head">
                    <strong>${escapeHtml(c.title)}</strong>
                    <span class="sync-conflict-badge">${escapeHtml(c.entityType)} · ${escapeHtml(c.conflictKind.replaceAll('_', ' '))}</span>
                  </div>
                  <div class="sync-conflict-summary">${escapeHtml(c.summary)}</div>
                  <div class="sync-ver-grid">
                    ${renderVersionCard('Computer', c.computerVersion, c.computerDeletedAt, c.entityType)}
                    ${renderVersionCard('Phone', c.phoneVersion, c.phoneDeletedAt, c.entityType)}
                  </div>
                  <div class="sync-choice-row">
                    ${[
                      { id: 'keep_computer', label: 'Keep Computer' },
                      { id: 'keep_phone', label: 'Keep Phone' },
                      { id: 'keep_both', label: 'Keep Both' },
                      { id: 'manual_merge', label: 'Resolve Manually' },
                    ]
                      .map(
                        (opt) => `
                      <button
                        type="button"
                        class="sync-choice-btn ${sel.choice === opt.id ? 'active' : ''}"
                        data-conflict-choice="${opt.id}"
                        data-conflict-target="${escapeHtml(c.conflictId)}"
                      >${opt.label}</button>
                    `
                      )
                      .join('')}
                  </div>
                  ${
                    isManual
                      ? `
                    <div class="sync-manual-box">
                      <input
                        type="text"
                        class="${isMobile ? 'm-input' : 'text-input'}"
                        data-manual-field="title"
                        data-conflict-target="${escapeHtml(c.conflictId)}"
                        value="${escapeHtml(manualTitle)}"
                        placeholder="Merged title"
                      />
                      ${
                        c.entityType === 'task'
                          ? `
                        <input
                          type="text"
                          class="${isMobile ? 'm-input' : 'text-input'}"
                          data-manual-field="details"
                          data-conflict-target="${escapeHtml(c.conflictId)}"
                          value="${escapeHtml(manualDetails)}"
                          placeholder="Merged item details"
                        />
                        <label class="sync-manual-check">
                          <input
                            type="checkbox"
                            data-manual-field="completed"
                            data-conflict-target="${escapeHtml(c.conflictId)}"
                            ${manualCompleted ? 'checked' : ''}
                          />
                          <span>Mark item completed</span>
                        </label>
                      `
                          : `
                        <textarea
                          rows="3"
                          class="${isMobile ? 'm-textarea' : 'text-area'}"
                          data-manual-field="content"
                          data-conflict-target="${escapeHtml(c.conflictId)}"
                          placeholder="Merged note content"
                        >${escapeHtml(manualContent)}</textarea>
                      `
                      }
                    </div>
                  `
                      : ''
                  }
                </div>
              `;
            })
            .join('')}
        </div>
      `
          : ''
      }

      <div class="sync-wizard-actions">
        <button type="button" class="${btnSecondary}" data-wizard-action="back">Back</button>
        <button type="button" class="${btnSecondary}" data-wizard-action="cancel">Cancel</button>
        <button type="button" class="${btnPrimary}" data-wizard-action="confirm" ${allResolved ? '' : 'disabled'}>
          Confirm &amp; Synchronize
        </button>
      </div>
    </div>
  `;
}

/**
 * Renders persisted post-initial sync conflicts (from incremental delta sync) for interactive resolution.
 */
export function renderPersistedConflictsHtml(conflicts, { isMobile = false } = {}) {
  if (!conflicts || conflicts.length === 0) return '';
  const btnCls = isMobile ? 'm-btn m-btn-secondary' : 'btn btn-secondary';
  return `
    <div class="sync-sublist">
      <div class="sync-sublist-title sync-text-warn">Unresolved Conflicts (${conflicts.length})</div>
      ${conflicts
        .map((c) => {
          let localObj = null;
          let remoteObj = null;
          try {
            localObj = c.localSnapshotJson && c.localSnapshotJson !== 'null' ? JSON.parse(c.localSnapshotJson) : null;
          } catch {
            localObj = null;
          }
          try {
            remoteObj = c.remoteSnapshotJson && c.remoteSnapshotJson !== 'null' ? JSON.parse(c.remoteSnapshotJson) : null;
          } catch {
            remoteObj = null;
          }
          const title = localObj?.title || remoteObj?.title || c.entityId;
          return `
            <div class="sync-conflict-card" data-persisted-conflict="${escapeHtml(c.id)}">
              <div class="sync-conflict-head">
                <strong>${escapeHtml(title)}</strong>
                <span class="sync-conflict-badge">${escapeHtml(c.entityType)} · ${escapeHtml(c.conflictKind.replaceAll('_', ' '))}</span>
              </div>
              <div class="sync-ver-grid">
                ${renderVersionCard('This Device', localObj, null, c.entityType)}
                ${renderVersionCard('Remote Peer', remoteObj, null, c.entityType)}
              </div>
              <div class="sync-choice-row">
                <button type="button" class="${btnCls}" style="font-size: 12px; min-height: 34px; padding: 4px 10px;" data-resolve-conflict="${escapeHtml(c.id)}" data-resolve-choice="keep_computer">Keep Computer</button>
                <button type="button" class="${btnCls}" style="font-size: 12px; min-height: 34px; padding: 4px 10px;" data-resolve-conflict="${escapeHtml(c.id)}" data-resolve-choice="keep_phone">Keep Phone</button>
                <button type="button" class="${btnCls}" style="font-size: 12px; min-height: 34px; padding: 4px 10px;" data-resolve-conflict="${escapeHtml(c.id)}" data-resolve-choice="keep_both">Keep Both</button>
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

/**
 * Renders paired devices list with revoke actions.
 */
export function renderPeersListHtml(peers, { isMobile = false } = {}) {
  const activePeers = (peers || []).filter((p) => !p.revokedAt);
  if (activePeers.length === 0) {
    return `<div class="sync-muted-note">No paired devices yet. Pair a device on your local Wi-Fi/LAN to start synchronizing.</div>`;
  }
  const btnDanger = isMobile ? 'm-btn m-btn-danger' : 'btn btn-danger';
  const btnSecondary = isMobile ? 'm-btn m-btn-secondary' : 'btn btn-secondary';

  return `
    <div class="sync-sublist">
      ${activePeers
        .map(
          (p) => `
        <div class="sync-item-row">
          <div class="sync-item-info">
            <div class="sync-item-title">${escapeHtml(p.peerName)} <span class="sync-muted-inline">(${escapeHtml(p.peerPlatform)})</span></div>
            <div class="sync-item-meta tabular">
              ${p.peerHost ? `${escapeHtml(p.peerHost)}:${p.peerPort || 45821} · ` : ''}Initial sync: ${p.initialSyncCompleted ? 'Completed' : 'Pending'} · Last sync: ${escapeHtml(formatSyncTimestamp(p.lastSyncAt))}
            </div>
          </div>
          <div class="sync-item-actions">
            ${
              isMobile && !p.initialSyncCompleted
                ? `<button type="button" class="${btnSecondary}" style="min-height: 34px; padding: 4px 10px; font-size: 12px;" data-open-initial-wizard="${escapeHtml(p.peerDeviceId)}" data-peer-name="${escapeHtml(p.peerName)}">Initial Sync</button>`
                : ''
            }
            <button type="button" class="${btnDanger}" style="min-height: 34px; padding: 4px 10px; font-size: 12px;" data-revoke-peer="${escapeHtml(p.peerDeviceId)}">Revoke</button>
          </div>
        </div>
      `
        )
        .join('')}
    </div>
  `;
}

/**
 * Renders compact Synchronization History (metadata only — never duplicates note contents).
 */
export function renderSyncHistoryHtml(history) {
  if (!history || history.length === 0) {
    return `<div class="sync-muted-note">No synchronization events recorded yet.</div>`;
  }
  return `
    <div class="sync-sublist">
      ${history
        .slice(0, 10)
        .map(
          (h) => `
        <div class="sync-item-row">
          <div class="sync-item-info">
            <div class="sync-item-title">
              ${escapeHtml(h.syncType)}
              <span class="sync-status-dot ${h.status === 'success' ? 'ok' : 'error'}">${escapeHtml(h.status)}</span>
            </div>
            <div class="sync-item-meta tabular">
              ${escapeHtml(formatSyncTimestamp(h.completedAt))} · ${escapeHtml(h.sourceDeviceName)} → ${escapeHtml(h.targetDeviceName)} · +${h.addedCount} / ~${h.updatedCount} / -${h.deletedCount}${h.resolvedConflicts ? ` · ${h.resolvedConflicts} conflict(s)` : ''}
            </div>
            ${h.errorMessage ? `<div class="sync-item-error">${escapeHtml(h.errorMessage)}</div>` : ''}
          </div>
        </div>
      `
        )
        .join('')}
    </div>
  `;
}

/**
 * Renders Recoverable Pre-Sync SQLite Backups with Restore button.
 */
export function renderSyncBackupsHtml(backups, { isMobile = false } = {}) {
  if (!backups || backups.length === 0) {
    return `<div class="sync-muted-note">Recoverable pre-sync SQLite snapshots are created automatically before every initial synchronization.</div>`;
  }
  const btnSecondary = isMobile ? 'm-btn m-btn-secondary' : 'btn btn-secondary';
  return `
    <div class="sync-sublist">
      ${backups
        .slice(0, 6)
        .map(
          (b) => `
        <div class="sync-item-row">
          <div class="sync-item-info">
            <div class="sync-item-title">${escapeHtml(b.reason)}</div>
            <div class="sync-item-meta tabular">${escapeHtml(formatSyncTimestamp(b.createdAt))} · ${formatBytes(b.sizeBytes)}</div>
          </div>
          <div class="sync-item-actions">
            <button type="button" class="${btnSecondary}" style="min-height: 34px; padding: 4px 10px; font-size: 12px;" data-restore-backup="${escapeHtml(b.id)}">Restore</button>
          </div>
        </div>
      `
        )
        .join('')}
    </div>
  `;
}
