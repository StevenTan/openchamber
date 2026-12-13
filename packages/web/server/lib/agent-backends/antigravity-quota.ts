import { z } from 'zod';

const quota = z.object({
  status: z.literal('SUCCESS'),
  command: z.object({ data: z.object({ groups: z.array(z.object({
    name: z.string(),
    buckets: z.array(z.object({
      id: z.string(), window: z.string(), remaining_fraction: z.number().optional(), reset_time: z.string().optional(),
    })),
  })) }) }),
});

export function parseAntigravityQuota(stdout: string) {
  const { groups } = quota.parse(JSON.parse(stdout)).command.data;
  return { groups: groups.map(group => ({
    displayName: group.name,
    buckets: group.buckets.map(bucket => ({
      bucketId: bucket.id, window: bucket.window,
      ...bucket.remaining_fraction !== undefined && { remainingFraction: bucket.remaining_fraction },
      ...bucket.reset_time && { resetTime: bucket.reset_time },
    })),
  })) };
}
