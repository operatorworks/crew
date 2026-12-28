# December 28 evidence (UTC)

The following checks used existing artifacts and read-only queries. The deployed service ran from the same revision as this plan. The Crew operations table supplies model, size, outcome and timestamps. The daemon journal independently records both terminal resource errors. All rows below requested 512 × 512.

| Model | Submitted | Finished | Stored evidence |
| --- | --- | --- | --- |
| z-image-turbo | 16:00:22 | 16:00:33 | resource_exhausted |
| z-image-turbo | 16:05:18 | 16:05:55 | result_verified |
| z-image-turbo | 16:08:48 | 16:09:22 | result_verified |
| flux1-dev | 16:09:33 | 16:09:47 | resource_exhausted |
| z-image-turbo | 16:10:27 | 16:10:57 | result_verified |

* The kernel journal at 16:00:30–31, 16:02:35 and during the Flux failure records NV_ERR_NO_MEMORY in context-buffer allocation. The 16:02 direct Turbo retry died while importing Comfy model_management, in torch.cuda.mem_get_info. The diagnostic specifically reports CUDA_ERROR_OUT_OF_MEMORY from cuDevicePrimaryCtxRetain. A saved isolated probe stderr at 16:02:57 has the same signature.
* Turbo’s fault mtime is 16:02:37 (after the direct retry); Flux’s is 16:09:47. describe() suppresses actions for a fault younger than 60 seconds. CrewImagesView.swift lines 104, 139 and 149 explain the unavailable label, disabled Generate button and history text. The fault timeout is catalog policy, not a measurement of device recovery.
* Direct Turbo ran again at 16:03:48 and wrote a 512-square PNG at 16:04:22. Direct Flux started at 16:11:36 and wrote a 512-square PNG at 16:15:14. Both have component-open evidence. The phone Flux and Turbo submissions at 16:11:38 and 16:12:30 overlap that interval. At inspection the former was running and the latter waiting. They subsequently finished with result_verified at 16:19:24 and 16:19:57 respectively. This matches the adapter’s shared flock; historical per-acquisition lock traces were unavailable.
* sar reported 101.36 GiB available at 16:00:05 and 95.99 GiB at 16:10:00. This does not measure instantaneous GPU context allocatability. NVRM warnings also occur during successful jobs; kernel strings alone cannot classify an operation.
* The screenshots, successful host allocation, later standalone isolated-probe exit status and original Flux traceback were not independently available in the inspected artifacts. The second probe directory has a CUDA cache, which cannot establish its exit status. Flux has a matching time and kernel failure class, but its Python failure phase remains unconfirmed. Nothing here establishes a cold-start mechanism or a need for a resident warmup process.
