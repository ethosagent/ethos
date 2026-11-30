import { Checkbox, Input, Modal } from 'antd';
import { useState } from 'react';

/** Destroy needs the exact key typed; a running goal's workspace also needs Force checked. */
export function canConfirmDestroy(
  typed: string,
  key: string,
  goalRunning: boolean,
  force: boolean,
): boolean {
  if (typed !== key) return false;
  return goalRunning ? force : true;
}

export interface DestroyDialogProps {
  open: boolean;
  sandboxKey: string;
  goalRunning: boolean;
  onCancel: () => void;
  onConfirm: (force: boolean) => void;
}

export function DestroyDialog({
  open,
  sandboxKey,
  goalRunning,
  onCancel,
  onConfirm,
}: DestroyDialogProps) {
  const [typed, setTyped] = useState('');
  const [force, setForce] = useState(false);
  const ok = canConfirmDestroy(typed, sandboxKey, goalRunning, force);
  const reset = () => {
    setTyped('');
    setForce(false);
  };
  return (
    <Modal
      open={open}
      title="Destroy workspace"
      okText="Destroy"
      okButtonProps={{ danger: true, disabled: !ok }}
      onCancel={() => {
        reset();
        onCancel();
      }}
      onOk={() => {
        if (!ok) return;
        const f = force;
        reset();
        onConfirm(f);
      }}
      destroyOnHidden
    >
      <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        This deletes the workspace and its files. Type{' '}
        <span style={{ fontFamily: "'Geist Mono', monospace" }}>{sandboxKey}</span> to confirm.
      </p>
      <Input
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        placeholder={sandboxKey}
        aria-label="Type the workspace key to confirm"
      />
      {goalRunning ? (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--warning)', marginBottom: 6 }}>
            ⚠ This workspace belongs to a running goal.
          </div>
          <Checkbox checked={force} onChange={(e) => setForce(e.target.checked)}>
            Force
          </Checkbox>
        </div>
      ) : null}
    </Modal>
  );
}
