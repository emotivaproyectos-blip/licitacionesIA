#!/usr/bin/env python3
"""
LicitIA - Chrome Extension Production Packager
Generates a clean .zip package ready for upload to the Chrome Web Store.
"""

import json
import os
import sys
import zipfile

def package_extension():
    base_dir = os.path.dirname(os.path.abspath(__file__))
    dist_dir = os.path.join(base_dir, "dist")
    os.makedirs(dist_dir, exist_ok=True)

    manifest_path = os.path.join(base_dir, "manifest.json")
    if not os.path.exists(manifest_path):
        print(f"Error: manifest.json no encontrado en {manifest_path}")
        sys.exit(1)

    with open(manifest_path, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    version = manifest.get("version", "1.0.0")
    name = manifest.get("name", "licitia-extension")
    zip_filename = f"licitia-secop-extension-v{version}.zip"
    zip_filepath = os.path.join(dist_dir, zip_filename)

    # Archivos requeridos para producción
    files_to_pack = [
        "manifest.json",
        "background.js",
        "web_bridge.js",
        "offer_flow.js",
        "secop_automator.js",
        "tracking_flow.js",
        "secop_tracking.js",
    ]

    # Iconos
    icon_files = [
        os.path.join("icons", "icon16.png"),
        os.path.join("icons", "icon32.png"),
        os.path.join("icons", "icon48.png"),
        os.path.join("icons", "icon128.png"),
    ]

    print("Verificando integridad de archivos de la extensión...")
    missing = []
    for rel_path in files_to_pack + icon_files:
        full_path = os.path.join(base_dir, rel_path)
        if not os.path.exists(full_path):
            missing.append(rel_path)

    if missing:
        print(f"Error: Faltan archivos requeridos para el empaquetado: {missing}")
        sys.exit(1)

    # Crear el zip limpio
    if os.path.exists(zip_filepath):
        os.remove(zip_filepath)

    with zipfile.ZipFile(zip_filepath, "w", zipfile.ZIP_DEFLATED) as zipf:
        for rel_path in files_to_pack + icon_files:
            full_path = os.path.join(base_dir, rel_path)
            # Normalizar separadores a '/' en el zip
            arcname = rel_path.replace("\\", "/")
            zipf.write(full_path, arcname)
            print(f"  + Empaquetado: {arcname}")

    zip_size_kb = os.path.getsize(zip_filepath) / 1024
    print("\n" + "=" * 60)
    print("PAQUETE DE PRODUCCIÓN CREADO CON ÉXITO")
    print("=" * 60)
    print(f"Archivo: {zip_filepath}")
    print(f"Tamaño:  {zip_size_kb:.2f} KB")
    print(f"Versión: {version}")
    print("\nEste archivo .zip está listo para subir a Chrome Web Store Developer Dashboard:")
    print("https://chrome.google.com/webstore/devconsole/")

if __name__ == "__main__":
    package_extension()
