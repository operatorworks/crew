"""Validation shared by inventory publication and local execution admission."""
import json
import re

ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
STATES = {"ready", "preparing", "unavailable"}
REASONS = {"unqualified", "verifying", "verification_failed", "backend_unavailable"}


def require(value):
    if not value:
        raise ValueError("invalid image descriptor")


def integer(value, low, high):
    return type(value) is int and low <= value <= high


def action_descriptor(value, edit):
    defaults = value["defaults"]
    dimensions = value["dimensions"]
    require(isinstance(dimensions, list) and 1 <= len(dimensions) <= 64)
    sizes = set()
    for pair in dimensions:
        w, h = pair["width"], pair["height"]
        require(integer(w, 1, 4096) and integer(h, 1, 4096) and w*h <= 4194304)
        require((w, h) not in sizes)
        sizes.add((w, h))
    require(type(defaults["width"]) is int and type(defaults["height"]) is int
            and (defaults["width"], defaults["height"]) in sizes)
    allowed = {"width", "height"}
    for key, low, high in [("steps", 1, 1000), ("seed", 0, 2**32-1)]:
        if key in value:
            bounds = value[key]
            require(integer(bounds["min"], low, high) and integer(bounds["max"], bounds["min"], high))
            require(integer(defaults[key], bounds["min"], bounds["max"]))
            allowed.add(key)
    require(set(defaults) == allowed)
    require(integer(value["maxPromptBytes"], 1, 65536))
    require(("inputs" in value) == edit)
    if edit:
        inputs = value["inputs"]
        require(integer(inputs["min"], 1, 10) and integer(inputs["max"], inputs["min"], 10))
        require(integer(inputs["maxBytes"], 1, 8 << 20))
        types = inputs["types"]
        require(isinstance(types, list) and 1 <= len(types) <= 2
                and all(t in ("image/png", "image/jpeg") for t in types) and len(set(types)) == len(types))


def load_catalog(data):
    require(len(data) <= 262144)
    catalog = json.loads(data)
    require(type(catalog["version"]) is int and catalog["version"] == 1 and type(catalog["complete"]) is bool)
    models = catalog["models"]
    require(isinstance(models, list) and len(models) <= 64)
    seen = set()
    for model in models:
        require(ID.fullmatch(model["id"]) and model["id"] not in seen)
        seen.add(model["id"])
        label = model["label"]
        require(label.isprintable() and label.strip() and len(label.encode()) <= 256)
        require(model["state"] in STATES)
        if "reason" in model:
            require(model["reason"] in REASONS)
        actions = model.get("actions", {})
        require(isinstance(actions, dict))
        supported = {key: action for key, action in actions.items() if key in {"generate", "edit"}}
        require(model["state"] != "ready" or supported)
        for key, value in supported.items():
            action_descriptor(value, key == "edit")
        model["actions"] = supported
    return catalog


def validate_job(body, catalog):
    request = json.loads(body)
    require(set(request) == {"model", "action", "settings", "prompt", "inputs"})
    model = next((m for m in catalog["models"] if m["id"] == request["model"]), None)
    require(model and model["state"] == "ready")
    action = model["actions"].get(request["action"])
    require(action is not None)
    settings = request["settings"]
    require(set(settings) == set(action["defaults"]) and all(type(v) is int for v in settings.values()))
    require({"width": settings["width"], "height": settings["height"]} in action["dimensions"])
    for key in ("steps", "seed"):
        if key in action:
            require(action[key]["min"] <= settings[key] <= action[key]["max"])
    require(isinstance(request["prompt"], str) and 0 < len(request["prompt"].encode()) <= action["maxPromptBytes"])
    inputs = request["inputs"]
    require(isinstance(inputs, list))
    if "inputs" in action:
        limits = action["inputs"]
        require(limits["min"] <= len(inputs) <= limits["max"])
        for encoded in inputs:
            require(isinstance(encoded, str) and len(encoded) <= 4*((limits["maxBytes"]+2)//3))
    else:
        require(not inputs)
