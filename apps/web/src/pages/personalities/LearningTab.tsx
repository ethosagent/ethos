// The personality editor's Learning tab (key `learning`, label Learning), plan 05 Task F4. It holds the
// evolution block only; the experience block (experience-flywheel E5) and the adapter block (06 task 2.8)
// join this same tab. The Lineage tab stays results-only: the switch lives here, nowhere else.
//
// "Evolve this personality" adds or removes this id in `evolution.personalities`: it reads the current
// list fresh, then writes the whole list back through `rpc.config.update`, the one config writer. A
// built-in is disabled, matching `requireMutable` and the harness gate.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App as AntApp, Spin, Switch, Typography } from 'antd';
import { configKeys } from '../../features/config/api/keys';
import { evolveSwitchState, togglePersonality } from '../../lib/evolution';
import { rpc } from '../../rpc';
import { SectionHeading } from '../settings/components/section-heading';

export function LearningTab({ id, builtin }: { id: string; builtin: boolean }) {
  const qc = useQueryClient();
  const { notification } = AntApp.useApp();
  const { data, isLoading } = useQuery({
    queryKey: configKeys.all(),
    queryFn: () => rpc.config.get(),
  });

  const save = useMutation({
    mutationFn: async (on: boolean) => {
      // Fresh read: another tab may have changed the list since this one rendered.
      const current = (await rpc.config.get()).evolution.personalities;
      return rpc.config.update({
        evolution: { personalities: togglePersonality(current, id, on) },
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: configKeys.all() }),
    onError: (err) =>
      notification.error({ message: 'Save failed', description: (err as Error).message }),
  });

  if (isLoading || !data) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: 120 }}>
        <Spin />
      </div>
    );
  }
  const state = evolveSwitchState({
    personalities: data.evolution.personalities,
    id,
    builtin,
    globallyEnabled: data.evolution.enabled,
  });

  return (
    <section aria-labelledby="learning-evolution-h">
      <SectionHeading id="learning-evolution-h">Evolution</SectionHeading>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <Switch
          aria-label="Evolve this personality"
          checked={state.checked}
          disabled={state.disabled}
          loading={save.isPending}
          onChange={(on) => save.mutate(on)}
        />
        <Typography.Text strong>Evolve this personality</Typography.Text>
      </div>
      <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
        {state.note ?? (
          <>
            Lets <Typography.Text code>ethos harness</Typography.Text> search for a better version.
            Results appear on the Lineage tab; nothing reaches this personality until you approve it
            in Learning.
          </>
        )}
      </Typography.Paragraph>
    </section>
  );
}
