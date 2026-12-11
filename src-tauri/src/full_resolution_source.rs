//! Full-resolution output for a model shown as a reduced preview (the
//! `full-resolution-output` experiment): an STL too large to display is decimated at load
//! (`stl_preview` in `mesh_resident.rs`), and only the preview stays resident. Export and slicing
//! ask this command for the source file instead: it reads the file from disk, places it where the
//! preview sits, adds the applied cavity and cuts the baked holes again, and stores the result for
//! the one output that asked. The caller drops it once the output has read it, so the full mesh is
//! never kept between outputs.

use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use dragonfruit_mesh_core::mesh::IndexedMesh;
use dragonfruit_mesh_core::mesh_ops;
use dragonfruit_mesh_core::three::make_translation;
use dragonfruit_mesh_repair::{io, punch_cylinders, HolePunchOptions, HolePunchSpec};
use serde::{Deserialize, Serialize};

use crate::mesh_resident::blocking;
use crate::mesh_store::{self, Entry, MeshStore, Owner};

/// What `mesh_load_full_resolution` builds.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FullResolutionRequest {
    /// The binary STL the preview was decimated from.
    pub path: String,
    /// The triangles the file held at import; a file that no longer matches is refused.
    pub triangle_count: u32,
    /// The translation the import's centring gave the preview (`mesh_scene_finalize`), which
    /// moves the file's coordinates into the model's geometry frame.
    pub translation: [f64; 3],
    /// A stored mesh in the geometry frame added after the file: the applied cavity.
    #[serde(default)]
    pub cavity_mesh_id: Option<String>,
    /// Holes baked into the preview, cut again with the same boolean.
    #[serde(default)]
    pub punches: Vec<SourcePunch>,
    pub client_id: String,
}

/// A hole as the preview's punch cut it. `start` is in the geometry frame (mm), not normalised,
/// because the full mesh's bounds differ from the preview's that the hole was placed against.
/// `direction` and `length_mm` pass through as the preview's punch had them.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcePunch {
    pub start: [f32; 3],
    pub radius_mm: f32,
    #[serde(default)]
    pub radius_y_mm: Option<f32>,
    #[serde(default)]
    pub direction: Option<[f32; 3]>,
    #[serde(default)]
    pub length_mm: Option<f32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullResolutionResult {
    pub mesh_id: String,
    pub triangle_count: u32,
}

/// Fails unless `path` is still a binary STL of `triangle_count` triangles.
fn check_source_file(path: &str, triangle_count: u32) -> Result<(), String> {
    let mut file =
        std::fs::File::open(path).map_err(|e| format!("Failed opening mesh source '{path}': {e}"))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("Failed inspecting mesh source '{path}': {e}"))?
        .len();
    let mut header = [0u8; 84];
    let header_ok = file.read_exact(&mut header).is_ok()
        && u32::from_le_bytes(header[80..84].try_into().unwrap()) == triangle_count;
    if !header_ok || file_len != 84 + 50 * u64::from(triangle_count) {
        return Err(format!(
            "Mesh source '{path}' is no longer the binary STL of {triangle_count} triangles it was at import"
        ));
    }
    Ok(())
}

/// The full-resolution mesh `request` describes, in the model's geometry frame.
pub fn full_resolution_mesh(
    store: &MeshStore,
    request: &FullResolutionRequest,
) -> Result<IndexedMesh, String> {
    let started = std::time::Instant::now();
    check_source_file(&request.path, request.triangle_count)?;
    let cavity = match &request.cavity_mesh_id {
        Some(id) => Some(store.get_indexed(id)?),
        None => None,
    };

    let mut mesh = io::load_mesh_from_path(Path::new(&request.path))
        .map_err(|e| format!("Failed to load mesh source '{}': {e}", request.path))?;
    let [x, y, z] = request.translation;
    mesh_ops::apply_matrix4_to_mesh(&mut mesh, &make_translation(x, y, z));

    if let Some(cavity) = cavity {
        let base = mesh.positions.len() as u32;
        mesh.positions.extend_from_slice(&cavity.positions);
        mesh.triangles
            .extend(cavity.triangles.iter().map(|t| t.map(|v| v + base)));
    }

    if !request.punches.is_empty() {
        let bbox = mesh.bbox();
        let norm = |value: f32, min: f32, max: f32| {
            let span = max - min;
            if span.abs() <= 1e-9 {
                0.5
            } else {
                (value - min) / span
            }
        };
        let options = HolePunchOptions {
            punches: request
                .punches
                .iter()
                .map(|punch| HolePunchSpec {
                    center_norm: [
                        norm(punch.start[0], bbox.min.x, bbox.max.x),
                        norm(punch.start[1], bbox.min.y, bbox.max.y),
                        norm(punch.start[2], bbox.min.z, bbox.max.z),
                    ],
                    radius_mm: punch.radius_mm,
                    radius_y_mm: punch.radius_y_mm,
                    direction: punch.direction,
                    length_mm: punch.length_mm,
                })
                .collect(),
        };
        let outcome = punch_cylinders(mesh, &options);
        let report = &outcome.report;
        if report.output_triangle_count == report.source_triangle_count {
            return Err(format!(
                "The hole punch boolean could not cut the full-resolution mesh of '{}'",
                request.path
            ));
        }
        mesh = outcome.mesh;
    }

    log::info!(
        "[mesh_load_full_resolution] {} -> {} triangles ({} cavity, {} holes) in {:.1}s",
        request.path,
        mesh.triangles.len(),
        if request.cavity_mesh_id.is_some() { "with" } else { "no" },
        request.punches.len(),
        started.elapsed().as_secs_f64()
    );
    Ok(mesh)
}

/// Builds the full-resolution mesh of a reduced preview and stores it for the client. The result
/// is the caller's to drop once its output has read it; the cavity stays as it was.
#[tauri::command]
pub async fn mesh_load_full_resolution(
    request: FullResolutionRequest,
) -> Result<FullResolutionResult, String> {
    let owner = Owner::client(&request.client_id, "mesh_load_full_resolution")?;
    blocking("mesh_load_full_resolution", move || {
        let store = mesh_store::global();
        let mesh = full_resolution_mesh(store, &request)?;
        let triangle_count = mesh.triangles.len() as u32;
        let mesh_id = store.put(owner, Entry::Indexed(Arc::new(mesh)));
        Ok(FullResolutionResult {
            mesh_id,
            triangle_count,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use dragonfruit_mesh_core::mesh::Vec3;

    /// The twelve triangles of the cube [0, size]³, outward-wound.
    fn cube_triangles(size: f32) -> Vec<[[f32; 3]; 3]> {
        let c = |i: usize| -> [f32; 3] {
            [
                if i & 1 != 0 { size } else { 0.0 },
                if i & 2 != 0 { size } else { 0.0 },
                if i & 4 != 0 { size } else { 0.0 },
            ]
        };
        let quads = [
            [0, 2, 3, 1], // z = 0
            [4, 5, 7, 6], // z = size
            [0, 1, 5, 4], // y = 0
            [2, 6, 7, 3], // y = size
            [0, 4, 6, 2], // x = 0
            [1, 3, 7, 5], // x = size
        ];
        quads
            .iter()
            .flat_map(|q| [[c(q[0]), c(q[1]), c(q[2])], [c(q[0]), c(q[2]), c(q[3])]])
            .collect()
    }

    fn write_stl(name: &str, triangles: &[[[f32; 3]; 3]]) -> String {
        let mut stl = vec![0u8; 84];
        stl[80..84].copy_from_slice(&(triangles.len() as u32).to_le_bytes());
        for triangle in triangles {
            stl.extend_from_slice(&[0u8; 12]);
            for corner in triangle {
                for value in corner {
                    stl.extend_from_slice(&value.to_le_bytes());
                }
            }
            stl.extend_from_slice(&[0u8; 2]);
        }
        let dir = std::env::temp_dir().join(format!(
            "df-full-resolution-test-{}-{name}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("source.stl");
        std::fs::write(&path, stl).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn request(path: &str, triangle_count: u32) -> FullResolutionRequest {
        FullResolutionRequest {
            path: path.to_string(),
            triangle_count,
            translation: [-5.0, 0.0, -5.0],
            cavity_mesh_id: None,
            punches: Vec::new(),
            client_id: "full-resolution-test".into(),
        }
    }

    #[test]
    fn the_source_is_placed_in_the_geometry_frame() {
        let path = write_stl("placed", &cube_triangles(10.0));
        let store = MeshStore::new(1 << 30);
        let mesh = full_resolution_mesh(&store, &request(&path, 12)).unwrap();
        assert_eq!(mesh.triangles.len(), 12);
        let bbox = mesh.bbox();
        assert_eq!(bbox.min, Vec3::new(-5.0, 0.0, -5.0));
        assert_eq!(bbox.max, Vec3::new(5.0, 10.0, 5.0));
    }

    #[test]
    fn a_source_that_changed_since_import_is_refused() {
        let path = write_stl("changed", &cube_triangles(10.0));
        let store = MeshStore::new(1 << 30);
        let error = full_resolution_mesh(&store, &request(&path, 13)).unwrap_err();
        assert!(error.contains("no longer"), "{error}");
    }

    #[test]
    fn the_cavity_is_added_after_the_source() {
        let path = write_stl("cavity", &cube_triangles(10.0));
        let store = MeshStore::new(1 << 30);
        let cavity = IndexedMesh {
            positions: vec![
                Vec3::new(-1.0, 4.0, -1.0),
                Vec3::new(1.0, 4.0, -1.0),
                Vec3::new(0.0, 6.0, 1.0),
            ],
            triangles: vec![[0, 2, 1]],
        };
        let cavity_id = store.put(
            Owner::Frontend("full-resolution-test".into()),
            Entry::Indexed(Arc::new(cavity)),
        );
        let mut req = request(&path, 12);
        req.cavity_mesh_id = Some(cavity_id.clone());
        let mesh = full_resolution_mesh(&store, &req).unwrap();
        assert_eq!(mesh.triangles.len(), 13);
        let last = mesh.triangles[12];
        assert_eq!(mesh.positions[last[1] as usize], Vec3::new(0.0, 6.0, 1.0));
        // The cavity stays for its owner to drop.
        assert!(store.get_indexed(&cavity_id).is_ok());
    }

    #[test]
    fn baked_holes_are_cut_again_at_their_geometry_frame_position() {
        let path = write_stl("punched", &cube_triangles(10.0));
        let store = MeshStore::new(1 << 30);
        let mut req = request(&path, 12);
        // Straight down through the middle of the top face, in the placed frame.
        req.punches = vec![SourcePunch {
            start: [0.0, 10.0, 0.0],
            radius_mm: 1.5,
            radius_y_mm: None,
            direction: Some([0.0, -1.0, 0.0]),
            length_mm: Some(4.0),
        }];
        let mesh = full_resolution_mesh(&store, &req).unwrap();
        assert!(mesh.triangles.len() > 12, "{} triangles", mesh.triangles.len());
        // The hole reaches 4 mm down from the top, around the axis x = z = 0.
        let floor = mesh
            .positions
            .iter()
            .filter(|p| p.x.abs() < 1.6 && p.z.abs() < 1.6 && p.y > 0.5 && p.y < 9.5)
            .map(|p| p.y)
            .fold(f32::INFINITY, f32::min);
        assert!((floor - 6.0).abs() < 0.05, "hole floor at {floor}");
    }

    #[test]
    fn a_hole_that_misses_the_mesh_fails_rather_than_drop_it() {
        let path = write_stl("missed", &cube_triangles(10.0));
        let store = MeshStore::new(1 << 30);
        let mut req = request(&path, 12);
        req.punches = vec![SourcePunch {
            start: [40.0, 40.0, 40.0],
            radius_mm: 0.5,
            radius_y_mm: None,
            direction: Some([0.0, -1.0, 0.0]),
            length_mm: Some(1.0),
        }];
        assert!(full_resolution_mesh(&store, &req).is_err());
    }
}
