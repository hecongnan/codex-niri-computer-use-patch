"""Read-only AT-SPI and image worker. One request at a time per process."""
import io
import json
import sys
import time
from collections import deque


def encode(job):
    from PIL import Image
    with Image.open(job["path"], formats=["PNG"]) as source:
        if source.size != (job["width"], job["height"]):
            raise ValueError("Screenshot geometry mismatch")
        region = job.get("region")
        image = source
        if region:
            x, y, w, h = (region[key] for key in ("x", "y", "width", "height"))
            if x < 0 or y < 0 or x + w > source.width or y + h > source.height:
                raise ValueError("Region outside the target screenshot")
            image = source.crop((x, y, x+w, y+h))
        if job["format"] == "jpeg":
            image = image.convert("RGB")
        scale = job["scale"]
        for _ in range(8):
            size = tuple(max(1, int(d * scale)) for d in image.size)
            out = image if image.size == size else image.resize(
                size, Image.Resampling.BILINEAR, reducing_gap=2.0)
            data = io.BytesIO()
            out.save(data, job["format"], quality=job["quality"], compress_level=2)
            length = data.tell()
            if length <= job["max_bytes"]:
                # Only the host picks either path in the private capture directory.
                with open(job["output"], "xb") as file:
                    file.write(data.getbuffer())
                return dict(width=size[0], height=size[1])
            scale *= 0.9 * (job["max_bytes"] / length) ** 0.5
        raise ValueError("Cannot satisfy screenshot size limit")


def safe(call, default=None):
    try:
        return call()
    except Exception:
        return default


def snapshot(job):
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi as A, GLib
    if not getattr(snapshot, 'initialized', False):
        A.init()
        snapshot.initialized = True
    A.set_timeout(250, 500)
    context = GLib.MainContext.default()
    for _ in range(256):
        if not context.iteration(False):
            break
    deadline = time.monotonic() + 1.4
    desktop = A.get_desktop(0)
    windows = []
    # Query only the bound process. Do not search other applications by title.
    for i in range(min(256, desktop.get_child_count())):
        app = desktop.get_child_at_index(i)
        if not app or safe(app.get_process_id) != job["pid"]:
            continue
        app.clear_cache_single()
        count = app.get_child_count()
        if count > 128:
            raise ValueError("Too many top-level windows for safe matching")
        for j in range(count):
            child = app.get_child_at_index(j)
            if child:
                windows.append(child)
    if not windows:
        return dict(accessibility_tree=[], accessibility_error="No AT-SPI window for this PID")
    if len(windows) > 1 or job["siblings"]:
        windows = [w for w in windows if job["title"] and safe(w.get_name) == job["title"]]
        if len(windows) != 1 or job["duplicate"]:
            raise ValueError("Ambiguous AT-SPI window within target process")
    queue = deque([(windows[0], None, 0)])
    nodes = []
    limit = job["max_nodes"]
    remaining = 1100000
    truncated = False
    while queue:
        if len(nodes) >= limit or time.monotonic() > deadline:
            truncated = True
            break
        node, parent, depth = queue.popleft()
        if node is None:
            continue
        node.clear_cache_single()
        role = safe(node.get_role_name, "unknown")
        secret = safe(node.get_role) == A.Role.PASSWORD_TEXT
        interfaces = safe(node.get_interfaces, [])
        state = safe(lambda: [s.value_nick for s in node.get_state_set().get_states()], [])
        count = max(0, safe(node.get_child_count, 0))
        index = len(nodes)
        item = dict(index=index, parent_index=parent, depth=depth, role=role,
                    name=(safe(node.get_name) or "")[:2048], child_count=count, states=state,
                    description=(safe(node.get_description) or "")[:1024],
                    supports_editable_text="EditableText" in interfaces)
        if "Component" in interfaces:
            rect = safe(lambda: node.get_extents(A.CoordType.SCREEN))
            if rect and rect.width > 0 and rect.height > 0 and rect.x > -2147483648:
                item["bounds"] = dict(x=rect.x, y=rect.y, width=rect.width, height=rect.height)
        if "Action" in interfaces:
            item["actions"] = [dict(name=safe(lambda: node.get_action_name(k), ""))
                               for k in range(min(16, safe(node.get_n_actions, 0)))]
        if job["detailed"]:
            item["object_ref"] = safe(lambda: node.path)
            for k, action in enumerate(item.get("actions", [])):
                action.update(index=k, description=safe(lambda: node.get_action_description(k), ""),
                              keybinding=safe(lambda: node.get_key_binding(k), ""))
        if secret:
            item["name"] = item["description"] = ""
        elif "Text" in interfaces:
            length = max(0, safe(node.get_character_count, 0))
            content = safe(lambda: A.Text.get_text(node, 0, min(4096, length)), "") if length else ""
            item["text"] = dict(content=content, character_count=length, truncated=length > 4096,
                                caret_offset=safe(node.get_caret_offset, -1))
            if job["detailed"]:
                selections = []
                for k in range(min(safe(node.get_n_selections, 0), 8)):
                    sel = safe(lambda: A.Text.get_selection(node, k))
                    if sel:
                        selections.append(dict(start_offset=sel.start_offset, end_offset=sel.end_offset))
                item["text"]["selections"] = selections
        if "Value" in interfaces and not secret:
            item["value"] = dict(current=safe(node.get_current_value),
                                 minimum=safe(node.get_minimum_value),
                                 maximum=safe(node.get_maximum_value),
                                 minimum_increment=safe(node.get_minimum_increment))
        remaining -= len(json.dumps(item))
        if remaining < 0:
            truncated = True
            break
        nodes.append(item)
        room = max(0, limit - len(nodes) - len(queue)) if depth < job["max_depth"] else 0
        truncated |= count > room
        for j in range(min(count, room)):
            if time.monotonic() > deadline:
                truncated = True
                break
            queue.append((safe(lambda: node.get_child_at_index(j)), index, depth+1))
    return dict(accessibility_tree=nodes, accessibility_truncated=truncated, accessibility_error=None)


for line in sys.stdin:
    try:
        request = json.loads(line)
        result = encode(request) if request["kind"] == "image" else snapshot(request)
        print(json.dumps(dict(result=result), allow_nan=False), flush=True)
    except Exception as exc:
        print(json.dumps(dict(error=str(exc)[:300])), flush=True)
    finally:
        request = result = line = None
