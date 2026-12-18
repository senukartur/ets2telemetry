#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include "scssdk_telemetry.h"
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

namespace {
unsigned registrations = 0, unregistrations = 0;
std::vector<std::string> channels;
SCSAPI_RESULT register_event(scs_event_t, scs_telemetry_event_callback_t, scs_context_t) { ++registrations; return SCS_RESULT_ok; }
SCSAPI_RESULT unregister_event(scs_event_t) { ++unregistrations; return SCS_RESULT_ok; }
SCSAPI_RESULT register_channel(scs_string_t name, scs_u32_t, scs_value_type_t, scs_u32_t, scs_telemetry_channel_callback_t, scs_context_t) {
  channels.emplace_back(name ? name : "");
  return SCS_RESULT_not_found;
}
bool verify_registration(const std::vector<std::string>& expected, unsigned events) {
  if (registrations != events || unregistrations != events) {
    std::cerr << "Expected " << events << " event registrations and removals, got " << registrations << " and " << unregistrations << '\n';
    return false;
  }
  for (std::size_t i = 0; i < expected.size() || i < channels.size(); ++i) {
    if (i < expected.size() && i < channels.size() && expected[i] == channels[i]) continue;
    std::cerr << "SDK channel " << i << " expected " << (i < expected.size() ? expected[i] : "<end>")
              << ", got " << (i < channels.size() ? channels[i] : "<end>") << '\n';
    return false;
  }
  return true;
}
SCSAPI_RESULT unregister_channel(scs_string_t, scs_u32_t, scs_value_type_t) { return SCS_RESULT_ok; }
}
int main(int argc, char** argv) {
  if (argc != 3 || sizeof(void*) != 8) return 1;
  std::ifstream input(argv[2]);
  std::vector<std::string> expected;
  for (std::string name; input >> name;) expected.push_back(name);
  if (!input.eof() || expected.empty()) { std::cerr << "Cannot read SDK channel fixture\n"; return 1; }
  HMODULE module = LoadLibraryA(argv[1]); if (!module) { std::cerr << "DLL load error " << GetLastError() << '\n'; return 1; }
  using Init = decltype(&scs_telemetry_init); using Shutdown = decltype(&scs_telemetry_shutdown);
  auto init = reinterpret_cast<Init>(GetProcAddress(module, "scs_telemetry_init"));
  auto shutdown = reinterpret_cast<Shutdown>(GetProcAddress(module, "scs_telemetry_shutdown"));
  bool passed = init && shutdown && !GetProcAddress(module, "ets2telemetry_test_directory") && !GetProcAddress(module, "ets2telemetry_test_endpoint") && !GetProcAddress(module, "ets2telemetry_test_write_pending");
  // Every other test-DLL seam (CAP0, the transport hook and protocol v1) is absent from the production DLL as well.
  for (const char* seam : {"ets2telemetry_test_capture_endpoint", "ets2telemetry_test_transport_hook", "ets2telemetry_test_v1_directory",
         "ets2telemetry_test_v1_endpoint", "ets2telemetry_test_v1_write_pending", "ets2telemetry_test_v1_attached"})
    passed = passed && !GetProcAddress(module, seam);
  if (passed) {
    passed = init(SCS_MAKE_VERSION(2,0), nullptr) == SCS_RESULT_unsupported && init(SCS_TELEMETRY_VERSION_1_01, nullptr) == SCS_RESULT_invalid_parameter;
    scs_telemetry_init_params_v100_t params{}; params.common.game_id = "eut2"; params.common.game_version = SCS_MAKE_VERSION(1,20);
    params.register_for_event = register_event; params.unregister_from_event = unregister_event; params.register_for_channel = register_channel; params.unregister_from_channel = unregister_channel;
    passed = passed && init(SCS_TELEMETRY_VERSION_1_01, &params) == SCS_RESULT_ok;
    shutdown(); shutdown(); passed = passed && verify_registration(expected, 6);
    registrations = unregistrations = 0; channels.clear();
    passed = passed && init(SCS_TELEMETRY_VERSION_1_00, &params) == SCS_RESULT_ok; shutdown();
    passed = passed && verify_registration(expected, 5);
  }
  FreeLibrary(module);
  std::cout << "Exact official SDK ABI exports/lifecycle: " << (passed ? "passed" : "failed") << '\n'; return passed ? 0 : 1;
}
