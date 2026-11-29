import asyncio
from datetime import datetime, timezone
from uuid import UUID

from app.core.exceptions import AppException
from app.modules.media.service import MediaService
from app.modules.tasks.service import TaskService, database_call
from app.modules.uploads.repository import UploadRepository
from app.modules.video.repository import VideoRepository


class TaskHistoryService:
    def __init__(self, tasks: TaskService, videos: VideoRepository, media: MediaService):
        self.tasks, self.videos, self.media = tasks, videos, media
        self.uploads = UploadRepository(tasks.repository.sessions)

    async def delete(self, user_id: UUID, task_id: UUID | None = None):
        count = await database_call(self.tasks.repository.delete_history, user_id, task_id)
        return {"deleted_count": count}

    async def list(self, limit: int, offset: int, user_id: UUID | None = None):
        records, total = await database_call(self.tasks.repository.list_recent, limit, offset, user_id=user_id)
        if not records:
            return {"items": [], "total": total, "limit": limit, "offset": offset}
        ids = set()
        upload_ids = {}
        for task in records:
            for value in (task.result_payload or {}).get("file_ids", []):
                try:
                    ids.add(UUID(value))
                except (ValueError, TypeError, AttributeError):
                    pass
            try:
                ids.add(UUID((task.result_payload or {}).get("file_id", "")))
            except (ValueError, TypeError, AttributeError):
                pass
            upload_id = task.input_payload.get("upload_id") or (task.result_payload or {}).get("upload_id")
            if isinstance(upload_id, str):
                try:
                    upload_ids[task.id] = UUID(upload_id)
                except ValueError:
                    pass

        async def snapshot(task):
            try:
                return await self.tasks.bus.snapshot(task.id)
            except AppException:
                return None

        async def read_snapshots():
            try:
                async with asyncio.timeout(1.5):
                    return await asyncio.gather(*(snapshot(task) for task in records))
            except TimeoutError:
                return [None] * len(records)

        async def available_files():
            return await self.media.available_ids(list(ids)) if ids else set()

        videos, snapshots, available, uploads = await asyncio.gather(
            database_call(self.videos.history_metadata, list({task.video_id for task in records if task.video_id})),
            read_snapshots(),
            available_files(),
            database_call(self.uploads.history_metadata, list(set(upload_ids.values())), user_id),
        )
        for task in records:
            upload = uploads.get(upload_ids.get(task.id))
            if (upload and upload["status"] == "validating" and upload["task_id"] == task.id
                    and task.status in {"failed", "cancelled", "expired"}):
                uploads[upload["id"]] = {**upload, "status": "failed", "error_code": task.error_code}
        items = []
        for task, cached in zip(records, snapshots):
            item = self.tasks.serialize(task, cached)
            video = videos.get(task.video_id)
            result = dict(item["result_payload"] or {})
            # A retained completed task does not imply its media file is still downloadable.
            batch_ids = [value for value in result.get("file_ids", []) if value in available]
            delivery_ready = bool(result.get("delivery_id") and result.get("expires_at") and
                datetime.fromisoformat(result["expires_at"]) > datetime.now(timezone.utc))
            downloadable = item["status"] == "completed" and (result.get("file_id") in available or bool(batch_ids) or delivery_ready)
            if "file_ids" in result:
                result["file_ids"] = batch_ids
            if not downloadable:
                result.pop("file_id", None)
                result.pop("download_url", None)
            item.update(video=video, upload=uploads.get(upload_ids.get(task.id)),
                        video_title=video["title"] if video else task.input_payload.get("title"),
                        download_available=downloadable, result_payload=result or None)
            # History needs no internal extractor/CLI arguments or original signed request payloads.
            item["input_payload"] = {k: v for k, v in task.input_payload.items() if k in {"preset_id", "language", "output_language"}}
            items.append(item)
        return {"items": items, "total": total, "limit": limit, "offset": offset}
