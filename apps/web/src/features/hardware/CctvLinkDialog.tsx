import { useState } from 'react';
import { Clock, ShieldAlert, Video } from 'lucide-react';
import { hasPermission, type CctvFootageWindow, type CctvSystem } from '@medimart/shared';
import { useApp } from '../../lib/context';
import { errorMessage } from '../../lib/api';
import { Badge, Button, FormError, Modal } from '../../components/ui';
import { formatDateTime } from '../inventory/lib';

type Footage = { systems: CctvSystem[]; windows: CctvFootageWindow[] };

/**
 * "Where in the footage is this sale?"
 *
 * The dialog deliberately shows the recorder-clock window instead of pretending to embed a video.
 * MeiMart has no access to the recorder's stream, so the useful, honest output is: which recorder,
 * which channels, which times on the recorder's own clock, how long the recording survives, and a
 * reference to quote when asking a person to pull the clip.
 */
export function CctvLinkDialog({
  open,
  onClose,
  saleId,
}: {
  open: boolean;
  onClose: () => void;
  saleId: string;
}) {
  const { api, user } = useApp();
  const canView = Boolean(user && hasPermission(user.permissions, 'cctv.view'));
  const [systems, setSystems] = useState<CctvSystem[] | null>(null);
  const [selected, setSelected] = useState('');
  const [purpose, setPurpose] = useState('');
  const [result, setResult] = useState<Footage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function loadSystems() {
    if (systems) return;
    try {
      const response = await api.request<{ systems: CctvSystem[] }>('/api/cctv/systems');
      setSystems(response.systems);
      if (response.systems[0]) setSelected(response.systems[0].id);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function lookup() {
    setError(null);
    setBusy(true);
    try {
      const response = await api.request<Footage>(`/api/cctv/sales/${saleId}/footage`, 'POST', {
        systemId: selected,
        purpose,
      });
      setResult(response);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Find this sale in the CCTV footage">
      <div className="modal-form">
        {!canView ? (
          <div className="hardware-access">
            <ShieldAlert size={20} />
            <p>
              Your account cannot view the CCTV linkage for a sale. Ask an owner or administrator
              for the <code>cctv.view</code> capability.
            </p>
          </div>
        ) : result ? (
          <div className="cctv-window">
            {result.windows.map((window) => (
              <div key={window.saleId}>
                <dl className="detail-list">
                  <div>
                    <span>Receipt</span>
                    <strong>{window.receiptNumber}</strong>
                  </div>
                  <div>
                    <span>Sale time</span>
                    <strong>{formatDateTime(window.completedAt)}</strong>
                  </div>
                  <div>
                    <span>Look on the recorder between</span>
                    <strong>
                      {formatDateTime(window.recorderStart)} — {formatDateTime(window.recorderEnd)}
                    </strong>
                  </div>
                  <div>
                    <span>Reference to quote</span>
                    <strong className="mono">{window.cctvReference}</strong>
                  </div>
                  <div>
                    <span>Footage retention</span>
                    <strong>
                      {window.retentionExpired ? (
                        <Badge tone="amber">
                          Likely overwritten after {formatDateTime(window.retentionExpiresAt)}
                        </Badge>
                      ) : (
                        <>Kept until {formatDateTime(window.retentionExpiresAt)}</>
                      )}
                    </strong>
                  </div>
                </dl>
                <h3 className="hardware-subheading">
                  <Video size={15} /> Channels to open
                </h3>
                <ul className="hardware-list">
                  {window.cameras.map((camera) => (
                    <li key={camera.id}>
                      <div>
                        <strong>{camera.name}</strong>
                        <span className="small muted">
                          Channel {camera.channel}
                          {camera.zone ? ` · ${camera.zone}` : ''}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
                <p className="small muted">
                  Open these channels on the recorder monitor or its phone app and jump to the time
                  above. MediMart does not store or stream the video; this record only tells you
                  where to look, and the review is logged against your name.
                </p>
              </div>
            ))}
          </div>
        ) : (
          <>
            <p className="small muted">
              Choose the recorder and say why you need the footage. The review is recorded in the
              CCTV access log.
            </p>
            <FormError message={error} />
            {systems === null ? (
              <Button type="button" variant="secondary" onClick={() => void loadSystems()}>
                <Clock size={15} /> Load CCTV systems
              </Button>
            ) : systems.length === 0 ? (
              <p className="small muted">
                No CCTV system is registered yet. An owner can add one under Hardware → CCTV
                linkage.
              </p>
            ) : (
              <>
                <label className="field-label">
                  CCTV system
                  <select
                    aria-label="CCTV system"
                    value={selected}
                    onChange={(event) => setSelected(event.target.value)}
                  >
                    {systems.map((system) => (
                      <option key={system.id} value={system.id}>
                        {system.name} ({system.cameras.length} cameras)
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field-label">
                  Reason for reviewing
                  <textarea
                    aria-label="Reason for reviewing footage"
                    className="inventory-textarea"
                    maxLength={300}
                    value={purpose}
                    placeholder="e.g. Customer disputed a refund on this receipt"
                    onChange={(event) => setPurpose(event.target.value)}
                  />
                </label>
                <div className="modal-actions">
                  <Button type="button" variant="secondary" onClick={onClose}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    busy={busy}
                    disabled={!selected || purpose.trim().length < 5}
                    onClick={() => void lookup()}
                  >
                    Show where to look
                  </Button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
