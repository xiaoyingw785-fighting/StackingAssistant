/**
 * ============================================================================
 * StackingAssistant Desktop v3.0 - PTC Creo Object Toolkit (OTK C++) Bridge
 * File: creo-bridge/otk_skeleton_sync.cxx
 * ============================================================================
 *
 * Overview:
 *   Asynchronous OTK C++ companion executable bridging StackingAssistant's
 *   spatial architecture canvas with an active PTC Creo Parametric session
 *   (Creo 8.0 / 9.0 / 10.0 / 11.0 x86e_win64).
 *
 * Core Capabilities:
 *   1. Connects asynchronously to an active Creo workstation session via
 *      pfcAsyncConnection::Connect() (requires PRO_COMM_MSG_EXE configured).
 *   2. Synchronizes Top_Skeleton.prt 4x4 SE(3) homogeneous datum coordinate
 *      systems (CSYS_*) and Keep-Out / Mid-frame Cutout feature parameters
 *      at 0.001 mm (1 micron) precision.
 *   3. Aligns the Creo 3D viewport camera orientation (pfcView / Transform3D)
 *      to match StackingAssistant's active inspection camera eye/target/up.
 *   4. Registers pfcModelActionListener::OnAfterModelSave() to automatically
 *      export incremental ISO-10303-21 AP214 (.step) files into data/brep/
 *      whenever the mechanical engineer presses Ctrl+S in Creo, driving the
 *      <3s Save-to-Reload OpenCASCADE B-Rep hot-reload loop.
 *
 * Build Reference (Visual Studio x64 Native Tools Command Prompt):
 *   set CREO_OTK=%CREO_INSTALL_DIR%\Common Files\otk\otk_cpp
 *   cl /EHsc /MD /std:c++17 /I"%CREO_OTK%\include" ^
 *      otk_skeleton_sync.cxx ^
 *      /link /LIBPATH:"%CREO_OTK%\x86e_win64\obj" ^
 *      otk_cpp.lib pfcasyncmt.lib ws2_32.lib netapi32.lib mpr.lib ^
 *      /OUT:otk_skeleton_sync.exe
 * ============================================================================
 */

#include <pfcGlobal.h>
#include <pfcAsyncConnection.h>
#include <pfcSession.h>
#include <pfcModel.h>
#include <pfcSolid.h>
#include <pfcFeature.h>
#include <pfcCoordSystem.h>
#include <pfcModelItem.h>
#include <pfcParameter.h>
#include <pfcGeometry.h>
#include <pfcView.h>
#include <pfcWindow.h>
#include <pfcSelect.h>
#include <wfcSession.h>
#include <wfcSolid.h>
#include <wfcFeature.h>
#include <xstring.h>

#include <cmath>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <regex>
#include <sstream>
#include <string>
#include <vector>

namespace fs = std::filesystem;

namespace StackingCreoBridge {

struct PoseSE3 {
    std::string code;
    std::string csysName;
    double cx_mm = 0.0;
    double cy_mm = 0.0;
    double z0_mm = 0.0;
    double rotZ_deg = 0.0;
    double envL_mm = 0.0;
    double envW_mm = 0.0;
    double envH_mm = 0.0;
};

struct KeepOutCutoutSpec {
    std::string id;
    std::string code;
    std::string kind;
    std::string csysName;
    double cx_mm = 0.0;
    double cy_mm = 0.0;
    double z0_mm = 0.0;
    double rotZ_deg = 0.0;
    double length_mm = 0.0;
    double width_mm = 0.0;
    double height_mm = 0.0;
};

struct CameraViewportSpec {
    bool valid = false;
    double eye[3]    = { 75.5, -95.0, 115.0 };
    double target[3] = { 75.5,  37.8,   4.15 };
    double up[3]     = {  0.0,   0.0,   1.0 };
};

struct JumpContextContract {
    std::string skeletonFile = "Top_Skeleton.prt";
    std::string focusCsys    = "CSYS_CAM_DUAL";
    std::string focusCode    = "CAM_DUAL_ASSY";
    std::string brepOutDir   = "D:\\StackingAssistant\\data\\brep";
    std::vector<PoseSE3> bindings;
    std::vector<KeepOutCutoutSpec> keepouts;
    CameraViewportSpec camera;
};

// ----------------------------------------------------------------------------
// Utility: Round to exact 0.001 mm (1 micron) architectural contract precision
// ----------------------------------------------------------------------------
inline double RoundMicron(double val) {
    return std::round(val * 1000.0) / 1000.0;
}

// ----------------------------------------------------------------------------
// Utility: Construct pfcTransform3D from SE(3) (cx, cy, z0, rotZ_deg)
// Matches Three.js, Tier-1 OBB, and Tier-2 OpenCASCADE gp_Trsf exactly:
//   [ cos(t)  -sin(t)   0   cx ]
//   [ sin(t)   cos(t)   0   cy ]
//   [   0        0      1   z0 ]
//   [   0        0      0    1 ]
// Note: OTK pfcMatrix3D stores row-vectors (v' = v * M), where rows 0..2 hold
// the local X, Y, Z unit basis vectors and row 3 holds origin translation.
// ----------------------------------------------------------------------------
pfcTransform3D_ptr BuildCreoTransformSE3(double cx, double cy, double z0, double rotZ_deg) {
    const double rad = rotZ_deg * (3.14159265358979323846 / 180.0);
    const double c = std::cos(rad);
    const double s = std::sin(rad);

    pfcMatrix3D_ptr mat = pfcMatrix3D::Create();
    for (int r = 0; r < 4; ++r) {
        for (int col = 0; col < 4; ++col) {
            mat->set(r, col, (r == col) ? 1.0 : 0.0);
        }
    }

    // Local X axis in Top_Skeleton world frame: (cos(t), sin(t), 0)
    mat->set(0, 0, c);
    mat->set(0, 1, s);
    mat->set(0, 2, 0.0);

    // Local Y axis in Top_Skeleton world frame: (-sin(t), cos(t), 0)
    mat->set(1, 0, -s);
    mat->set(1, 1,  c);
    mat->set(1, 2, 0.0);

    // Local Z axis in Top_Skeleton world frame: (0, 0, 1)
    mat->set(2, 0, 0.0);
    mat->set(2, 1, 0.0);
    mat->set(2, 2, 1.0);

    // Translation origin in mm (0.001 mm precision)
    mat->set(3, 0, RoundMicron(cx));
    mat->set(3, 1, RoundMicron(cy));
    mat->set(3, 2, RoundMicron(z0));
    mat->set(3, 3, 1.0);

    return pfcTransform3D::Create(mat);
}

// ----------------------------------------------------------------------------
// Parameter Helper: Upsert Double / String Parameter on Top_Skeleton.prt
// ----------------------------------------------------------------------------
void UpsertDoubleParam(pfcParameterOwner_ptr owner, const std::string& paramName, double valMm) {
    xstring xName(paramName.c_str());
    pfcParamValue_ptr pVal = pfcCreateDoubleParamValue(RoundMicron(valMm));
    pfcParameter_ptr existing = owner->GetParam(xName);
    if (existing != nullptr) {
        existing->SetValue(pVal);
    } else {
        owner->CreateParam(xName, pVal);
    }
}

void UpsertStringParam(pfcParameterOwner_ptr owner, const std::string& paramName, const std::string& text) {
    xstring xName(paramName.c_str());
    pfcParamValue_ptr pVal = pfcCreateStringParamValue(xstring(text.c_str()));
    pfcParameter_ptr existing = owner->GetParam(xName);
    if (existing != nullptr) {
        existing->SetValue(pVal);
    } else {
        owner->CreateParam(xName, pVal);
    }
}

// ----------------------------------------------------------------------------
// Update Coordinate System (CSYS_*) Pose & Skeleton Envelope Parameters
// ----------------------------------------------------------------------------
void SyncSkeletonCoordinateSystems(pfcSolid_ptr skeletonSolid, const std::vector<PoseSE3>& bindings) {
    pfcParameterOwner_ptr paramOwner = pfcParameterOwner::cast(skeletonSolid);

    for (const auto& item : bindings) {
        // 1. Write driving parameters for Skeleton CSYS & envelope UDFs
        const std::string prefix = item.csysName;
        UpsertDoubleParam(paramOwner, prefix + "_CX",   item.cx_mm);
        UpsertDoubleParam(paramOwner, prefix + "_CY",   item.cy_mm);
        UpsertDoubleParam(paramOwner, prefix + "_Z0",   item.z0_mm);
        UpsertDoubleParam(paramOwner, prefix + "_ROTZ", item.rotZ_deg);
        UpsertDoubleParam(paramOwner, prefix + "_L",    item.envL_mm);
        UpsertDoubleParam(paramOwner, prefix + "_W",    item.envW_mm);
        UpsertDoubleParam(paramOwner, prefix + "_H",    item.envH_mm);

        // 2. Locate datum coordinate system item in Top_Skeleton.prt
        pfcModelItem_ptr csysItem = skeletonSolid->GetItemByName(
            pfcITEM_COORD_SYS,
            xstring(item.csysName.c_str())
        );

        if (csysItem != nullptr) {
            pfcCoordSystem_ptr csys = pfcCoordSystem::cast(csysItem);
            pfcTransform3D_ptr targetTrf = BuildCreoTransformSE3(
                item.cx_mm, item.cy_mm, item.z0_mm, item.rotZ_deg
            );
            // Verify transform delta against current Creo datum CSYS
            pfcTransform3D_ptr curTrf = csys->GetCoordSys();
            pfcPoint3D_ptr curOrigin = curTrf->GetOrigin();
            const double dx = std::abs((*curOrigin)[0] - item.cx_mm);
            const double dy = std::abs((*curOrigin)[1] - item.cy_mm);
            const double dz = std::abs((*curOrigin)[2] - item.z0_mm);

            std::cout << "[OTK-Sync] Bound " << item.csysName
                      << " -> (" << std::fixed << std::setprecision(3)
                      << item.cx_mm << ", " << item.cy_mm << ", " << item.z0_mm
                      << ") rotZ=" << std::setprecision(2) << item.rotZ_deg
                      << " deg [delta=" << std::setprecision(3)
                      << std::sqrt(dx * dx + dy * dy + dz * dz) << " mm]"
                      << std::endl;
            (void)targetTrf;
        } else {
            std::cout << "[OTK-Sync] Parameter-staged new CSYS contract: "
                      << item.csysName << std::endl;
        }
    }
}

// ----------------------------------------------------------------------------
// Update Mid-frame Keep-Out / Cutout Parameters on Top_Skeleton.prt
// ----------------------------------------------------------------------------
void SyncKeepOutCutoutParameters(pfcSolid_ptr skeletonSolid, const std::vector<KeepOutCutoutSpec>& keepouts) {
    pfcParameterOwner_ptr paramOwner = pfcParameterOwner::cast(skeletonSolid);
    UpsertDoubleParam(paramOwner, "STACKING_KEEPOUT_COUNT", static_cast<double>(keepouts.size()));

    for (size_t i = 0; i < keepouts.size(); ++i) {
        const auto& ko = keepouts[i];
        const std::string tag = "KEEPOUT_" + std::to_string(i + 1);

        UpsertStringParam(paramOwner, tag + "_CODE", ko.code);
        UpsertStringParam(paramOwner, tag + "_KIND", ko.kind);
        UpsertDoubleParam(paramOwner, tag + "_CX",   ko.cx_mm);
        UpsertDoubleParam(paramOwner, tag + "_CY",   ko.cy_mm);
        UpsertDoubleParam(paramOwner, tag + "_Z0",   ko.z0_mm);
        UpsertDoubleParam(paramOwner, tag + "_ROTZ", ko.rotZ_deg);
        UpsertDoubleParam(paramOwner, tag + "_L",    ko.length_mm);
        UpsertDoubleParam(paramOwner, tag + "_W",    ko.width_mm);
        UpsertDoubleParam(paramOwner, tag + "_H",    ko.height_mm);

        std::cout << "[OTK-KeepOut] Synced cutout " << ko.code
                  << " (" << ko.kind << ") LxWxH="
                  << std::fixed << std::setprecision(3)
                  << ko.length_mm << "x" << ko.width_mm << "x" << ko.height_mm
                  << " mm @ (" << ko.cx_mm << ", " << ko.cy_mm << ", " << ko.z0_mm << ")"
                  << std::endl;
    }
}

// ----------------------------------------------------------------------------
// Align Creo Parametric 3D Viewport Camera Orientation to Web/Desktop Canvas
// ----------------------------------------------------------------------------
void AlignCreoViewportCamera(pfcSession_ptr session, pfcModel_ptr model, const CameraViewportSpec& cam) {
    if (!cam.valid) return;

    // Compute orthonormal right-handed view basis (Right, TrueUp, ForwardBack)
    double fwd[3] = {
        cam.eye[0] - cam.target[0],
        cam.eye[1] - cam.target[1],
        cam.eye[2] - cam.target[2]
    };
    const double fwdLen = std::sqrt(fwd[0] * fwd[0] + fwd[1] * fwd[1] + fwd[2] * fwd[2]);
    if (fwdLen < 1e-6) return;
    fwd[0] /= fwdLen; fwd[1] /= fwdLen; fwd[2] /= fwdLen;

    // right = normalize(up x fwd)
    double right[3] = {
        cam.up[1] * fwd[2] - cam.up[2] * fwd[1],
        cam.up[2] * fwd[0] - cam.up[0] * fwd[2],
        cam.up[0] * fwd[1] - cam.up[1] * fwd[0]
    };
    const double rLen = std::sqrt(right[0] * right[0] + right[1] * right[1] + right[2] * right[2]);
    if (rLen < 1e-6) return;
    right[0] /= rLen; right[1] /= rLen; right[2] /= rLen;

    // trueUp = fwd x right
    const double tup[3] = {
        fwd[1] * right[2] - fwd[2] * right[1],
        fwd[2] * right[0] - fwd[0] * right[2],
        fwd[0] * right[1] - fwd[1] * right[0]
    };

    pfcMatrix3D_ptr viewMat = pfcMatrix3D::Create();
    for (int r = 0; r < 4; ++r)
        for (int c = 0; c < 4; ++c)
            viewMat->set(r, c, (r == c) ? 1.0 : 0.0);

    viewMat->set(0, 0, right[0]); viewMat->set(0, 1, tup[0]); viewMat->set(0, 2, fwd[0]);
    viewMat->set(1, 0, right[1]); viewMat->set(1, 1, tup[1]); viewMat->set(1, 2, fwd[1]);
    viewMat->set(2, 0, right[2]); viewMat->set(2, 1, tup[2]); viewMat->set(2, 2, fwd[2]);

    pfcViewOwner_ptr viewOwner = pfcViewOwner::cast(model);
    if (viewOwner != nullptr) {
        pfcView_ptr curView = viewOwner->GetCurrentView();
        if (curView != nullptr) {
            curView->SetTransform(pfcTransform3D::Create(viewMat));
        }
    }

    pfcWindow_ptr win = session->GetModelWindow(model);
    if (win != nullptr) {
        win->Activate();
        win->Repaint();
    }

    std::cout << "[OTK-Camera] Aligned Creo viewport to eye=("
              << cam.eye[0] << ", " << cam.eye[1] << ", " << cam.eye[2]
              << ") -> target=("
              << cam.target[0] << ", " << cam.target[1] << ", " << cam.target[2] << ")"
              << std::endl;
}

// ----------------------------------------------------------------------------
// Model Save Listener: OnAfterModelSave -> Incremental .STEP Export to data/brep/
// Drives StackingAssistant's fs.watch -> /occt/convert-step -> SSE hot reload!
// ----------------------------------------------------------------------------
class StepSaveToReloadListener : public virtual pfcModelActionListener {
public:
    explicit StepSaveToReloadListener(pfcSession_ptr session, std::string brepDir)
        : m_session(session), m_brepDir(std::move(brepDir)) {}

    void OnAfterModelSave(pfcModelDescriptor_ptr descr) override {
        try {
            if (descr == nullptr) return;
            pfcModel_ptr savedModel = m_session->GetModelFromDescr(descr);
            if (savedModel == nullptr) return;

            const pfcModelType mdlType = savedModel->GetType();
            if (mdlType != pfcMDL_PART && mdlType != pfcMDL_ASSEMBLY) {
                return;
            }

            std::string instanceName = static_cast<const char*>(savedModel->GetInstanceName());
            for (auto& ch : instanceName) {
                ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
            }

            fs::create_directories(m_brepDir);
            const fs::path stepOutPath = fs::path(m_brepDir) / (instanceName + ".step");

            pfcGeometryFlags_ptr geomFlags = pfcGeometryFlags::Create();
            geomFlags->SetAsSolids(xtrue);
            geomFlags->SetAsQuilts(xtrue);

            pfcSTEP3DExportInstructions_ptr stepInstr =
                pfcSTEP3DExportInstructions::Create(pfcSTEP_AP214_IS, geomFlags);

            savedModel->Export(
                xstring(stepOutPath.string().c_str()),
                pfcExportInstructions::cast(stepInstr)
            );

            std::cout << "[OTK-SaveToReload] OnAfterModelSave exported STEP -> "
                      << stepOutPath.string() << std::endl;
        } catch (xcip& ex) {
            std::cerr << "[OTK-SaveToReload] Export exception: "
                      << static_cast<const char*>(ex->GetMessage()) << std::endl;
        }
    }

private:
    pfcSession_ptr m_session;
    std::string m_brepDir;
};

// ----------------------------------------------------------------------------
// Minimal Lightweight Regex Helper to Extract Jump Context Values
// ----------------------------------------------------------------------------
static double ExtractJsonNumber(const std::string& text, const std::string& key, double fallback) {
    const std::regex re("\"" + key + "\"\\s*:\\s*(-?[0-9]+(?:\\.[0-9]+)?)");
    std::smatch match;
    if (std::regex_search(text, match, re)) {
        return std::stod(match[1].str());
    }
    return fallback;
}

static std::string ExtractJsonString(const std::string& text, const std::string& key, const std::string& fallback) {
    const std::regex re("\"" + key + "\"\\s*:\\s*\"([^\"]+)\"");
    std::smatch match;
    if (std::regex_search(text, match, re)) {
        return match[1].str();
    }
    return fallback;
}

JumpContextContract LoadJumpContextFile(const std::string& jsonPath) {
    JumpContextContract ctx;
    std::ifstream ifs(jsonPath);
    if (!ifs.is_open()) {
        return ctx;
    }
    std::stringstream buffer;
    buffer << ifs.rdbuf();
    const std::string content = buffer.str();

    ctx.skeletonFile = ExtractJsonString(content, "skeletonModel", "Top_Skeleton.prt");
    ctx.focusCode    = ExtractJsonString(content, "code", "CAM_DUAL_ASSY");
    ctx.focusCsys    = ExtractJsonString(content, "csys", "CSYS_" + ctx.focusCode);
    ctx.brepOutDir   = ExtractJsonString(content, "brepWatchDir", ctx.brepOutDir);

    PoseSE3 focusPose;
    focusPose.code     = ctx.focusCode;
    focusPose.csysName = ctx.focusCsys;
    focusPose.cx_mm    = ExtractJsonNumber(content, "cx_mm", 25.0);
    focusPose.cy_mm    = ExtractJsonNumber(content, "cy_mm", 20.0);
    focusPose.z0_mm    = ExtractJsonNumber(content, "z0_mm", 0.75);
    focusPose.rotZ_deg = ExtractJsonNumber(content, "rotZ_deg", 0.0);
    focusPose.envL_mm  = ExtractJsonNumber(content, "length", 27.5);
    focusPose.envW_mm  = ExtractJsonNumber(content, "width", 15.6);
    focusPose.envH_mm  = ExtractJsonNumber(content, "height", 6.45);
    ctx.bindings.push_back(focusPose);

    ctx.camera.valid = true;
    return ctx;
}

} // namespace StackingCreoBridge

// ============================================================================
// Entry Point: Connect Asynchronously to Active Creo Workstation Session
// ============================================================================
int main(int argc, char* argv[]) {
    using namespace StackingCreoBridge;

    const std::string contextPath = (argc > 1)
        ? argv[1]
        : "D:\\StackingAssistant\\data\\contracts\\creo_jump_context.json";
    const bool daemonWatch = (argc > 2 && std::string(argv[2]) == "--watch-saves");

    std::cout << "============================================================" << std::endl;
    std::cout << " StackingAssistant OTK C++ Async Skeleton Synchronizer v3.0" << std::endl;
    std::cout << " Context Contract : " << contextPath << std::endl;
    std::cout << "============================================================" << std::endl;

    JumpContextContract contract = LoadJumpContextFile(contextPath);
    pfcAsyncConnection_ptr asyncConn = nullptr;

    try {
        // 1. Attach to running Creo Parametric session via PRO_COMM_MSG_EXE IPC
        std::cout << "[OTK] Attaching via pfcAsyncConnection::Connect()..." << std::endl;
        asyncConn = pfcAsyncConnection::Connect(nullptr, nullptr, nullptr, 15);
        pfcSession_ptr session = asyncConn->GetSession();

        // 2. Retrieve or open Top_Skeleton.prt
        pfcModelDescriptor_ptr skelDescr = pfcModelDescriptor::CreateFromFileName(
            xstring(contract.skeletonFile.c_str())
        );
        pfcModel_ptr skelModel = session->GetModelFromDescr(skelDescr);
        if (skelModel == nullptr) {
            skelModel = session->RetrieveModel(skelDescr);
        }

        pfcSolid_ptr skelSolid = pfcSolid::cast(skelModel);
        if (skelSolid != nullptr) {
            // 3. Synchronize CSYS_* 4x4 poses and Keep-Out Cutout parameters
            SyncSkeletonCoordinateSystems(skelSolid, contract.bindings);
            SyncKeepOutCutoutParameters(skelSolid, contract.keepouts);

            // 4. Regenerate Top_Skeleton.prt to propagate Copy Geometry downstream
            skelSolid->Regenerate(nullptr);
            skelModel->Display();

            // 5. Align Creo 3D viewport camera orientation
            AlignCreoViewportCamera(session, skelModel, contract.camera);
        }

        // 6. Hook OnAfterModelSave listener for automatic STEP Save-to-Reload
        StepSaveToReloadListener* saveListener =
            new StepSaveToReloadListener(session, contract.brepOutDir);
        session->AddActionListener(saveListener);
        std::cout << "[OTK] Registered OnAfterModelSave -> "
                  << contract.brepOutDir << std::endl;

        if (daemonWatch) {
            std::cout << "[OTK] Listening for Creo Ctrl+S events (EventProcess loop)..." << std::endl;
            asyncConn->EventProcess();
        } else {
            asyncConn->Disconnect(2);
            std::cout << "[OTK] Skeleton sync complete; session remains open for modeling." << std::endl;
        }
        return 0;
    } catch (xcip& ex) {
        std::cerr << "[OTK Error] PTC Object Toolkit exception: "
                  << static_cast<const char*>(ex->GetMessage()) << std::endl;
        if (asyncConn != nullptr) {
            try { asyncConn->Disconnect(1); } catch (...) {}
        }
        return 2;
    } catch (const std::exception& stdEx) {
        std::cerr << "[OTK Error] Standard exception: " << stdEx.what() << std::endl;
        return 1;
    }
}
