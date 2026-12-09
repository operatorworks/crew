import { z } from "zod";

const path = z.string().max(4096).regex(/^\/[A-Za-z0-9_./-]+$/);
export const brokerWorkerPrograms = z.strictObject({ credentialHelper: path, hooksDirectory: path });
export const brokerDispatchConfiguration = z.strictObject({ launcher: path, node: path, worker: path, readWorker: path, watchWorker:path, programs: brokerWorkerPrograms,
  cgroupRoot: path.startsWith("/sys/fs/cgroup/"), credentialUid: z.int().min(1000).max(60000), credentialGid: z.int().min(1000).max(60000) });
