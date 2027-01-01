// src/__tests__/unit/ai-scheduler.test.ts
import { describe, it, expect } from 'vitest';
import { aiScheduler, type ScheduledTask } from '@/lib/ai-scheduler';

function makeTask(overrides: Partial<Omit<ScheduledTask, 'id'>> = {}): Omit<ScheduledTask, 'id'> {
  return {
    name: 'Test task',
    type: 'build',
    scheduledAt: new Date().toISOString(),
    status: 'pending',
    priority: 'medium',
    estimatedDuration: 0,
    dependencies: [],
    ...overrides,
  };
}

describe('AIScheduler', () => {
  it('cancels a pending queued task', () => {
    const task = aiScheduler.scheduleBuild('project-cancel');

    expect(aiScheduler.getPendingTasks().some((item) => item.id === task.id)).toBe(true);
    expect(aiScheduler.cancelTask(task.id)).toBe(true);
    expect(aiScheduler.getPendingTasks().some((item) => item.id === task.id)).toBe(false);
    expect(aiScheduler.cancelTask(task.id)).toBe(false);
  });

  it('executes tasks in priority order', async () => {
    const schedule = aiScheduler.createSchedule('priority-test', [
      makeTask({ name: 'low', priority: 'low' }),
      makeTask({ name: 'high', priority: 'high' }),
      makeTask({ name: 'critical', priority: 'critical' }),
    ]);

    const result = await aiScheduler.executeSchedule(schedule.id);

    expect(result.status).toBe('completed');
    expect(result.tasks.map((task) => task.status)).toEqual(['completed', 'completed', 'completed']);
    expect(result.tasks.every((task) => task.result !== undefined)).toBe(true);
  });

  it('fails a schedule when a dependency is not met', async () => {
    const schedule = aiScheduler.createSchedule('dependency-test', [
      makeTask({ name: 'blocked', dependencies: ['missing-task-id'] }),
    ]);

    const result = await aiScheduler.executeSchedule(schedule.id);

    expect(result.status).toBe('failed');
    expect(result.tasks[0]?.status).toBe('failed');
    expect(result.tasks[0]?.error).toBe('Dependencies not met');
  });
});
