"""Equivalent schema forms supported by the pinned Swift OpenAPI generator."""
import json
import sys


def normalize(value):
    if isinstance(value, list):
        return [normalize(item) for item in value]
    if not isinstance(value, dict):
        return value
    node = {key: normalize(item) for key, item in value.items()}
    variants = node.get("anyOf")
    if isinstance(variants, list) and len(variants) == 2 and {"type": "null"} in variants:
        other = variants[0] if variants[1] == {"type": "null"} else variants[1]
        if isinstance(other, dict) and isinstance(other.get("type"), str) and other["type"] != "null":
            outer = {key: item for key, item in node.items() if key != "anyOf"}
            if any(key in other and item != other[key] for key, item in outer.items()):
                raise ValueError("Nullable normalization would overwrite a schema constraint")
            node = {**other, **outer, "type": [other["type"], "null"]}
    if node.get("type") == "array" and node.get("maxItems") == 0 and node.get("items") == {"not": {}}:
        node["items"] = {}
    prefix = node.get("prefixItems")
    if node.get("type") == "array" and node.get("minItems") == node.get("maxItems") == 1 and isinstance(prefix, list) and len(prefix) == 1:
        node["items"] = prefix[0]
        del node["prefixItems"]
    return node


if __name__ == "__main__":
    json.dump(normalize(json.load(sys.stdin)), sys.stdout, indent=2, ensure_ascii=False)
    sys.stdout.write("\n")
