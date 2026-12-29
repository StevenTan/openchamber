import React from 'react';
import { useProjectsStore } from '@/stores/useProjectsStore';
import type { SessionMenuSlots } from '../sessions/sessionMenuSlots';
import type { WorkVisibilityTarget } from './workVisibility';
import { WorkVisibilityMenu } from './WorkVisibilityMenu';

type Props = {
  slots: SessionMenuSlots;
  target: Exclude<WorkVisibilityTarget, { kind: 'project' }>;
};

export function InheritedWorkVisibilityMenu({ slots, target }: Props): React.ReactNode {
  const projectPath = useProjectsStore((state) => state.projects.find((project) => project.id === target.projectId)?.path);
  return <WorkVisibilityMenu slots={slots} target={target} projectPath={projectPath} />;
}
