cmake_minimum_required(VERSION 3.21)
project(opensky_cuda_runtime NONE)

if(NOT WIN32)
  message(FATAL_ERROR "CUDA runtime collection is only supported on Windows.")
endif()
if(NOT EXISTS "${OPENSKY_CUDA_EXECUTABLE}")
  message(FATAL_ERROR "CUDA server executable not found: ${OPENSKY_CUDA_EXECUTABLE}")
endif()
if(NOT IS_DIRECTORY "${OPENSKY_CUDA_BIN}")
  message(FATAL_ERROR "CUDA Toolkit bin directory not found: ${OPENSKY_CUDA_BIN}")
endif()

file(TO_CMAKE_PATH "${OPENSKY_CUDA_EXECUTABLE}" _cuda_executable)
file(TO_CMAKE_PATH "${OPENSKY_CUDA_BIN}" _cuda_bin)
cmake_path(REMOVE_TRAILING_SEPARATORS _cuda_bin)
string(TOLOWER "${_cuda_bin}/" _cuda_bin_prefix)
file(TO_CMAKE_PATH "${CMAKE_INSTALL_PREFIX}" _install_prefix)
set(OPENSKY_CUDA_EXECUTABLE "${_cuda_executable}")
set(OPENSKY_CUDA_BIN "${_cuda_bin}")
set(OPENSKY_CUDA_BIN_PREFIX "${_cuda_bin_prefix}")
set(OPENSKY_INSTALL_PREFIX "${_install_prefix}")
set(_collector "${CMAKE_CURRENT_BINARY_DIR}/collect-runtime.cmake")

# GET_RUNTIME_DEPENDENCIES must run at install time. It follows the executable's
# transitive PE imports, so dependencies such as cuBLASLt's own DLLs are staged.
set(_collector_content [=[
file(GET_RUNTIME_DEPENDENCIES
  EXECUTABLES [==[@OPENSKY_CUDA_EXECUTABLE@]==]
  DIRECTORIES [==[@OPENSKY_CUDA_BIN@]==]
  RESOLVED_DEPENDENCIES_VAR _resolved
  UNRESOLVED_DEPENDENCIES_VAR _unresolved
  PRE_EXCLUDE_REGEXES [==[api-ms-.*]==] [==[ext-ms-.*]==]
)
foreach(_dependency IN LISTS _resolved)
  file(TO_CMAKE_PATH "${_dependency}" _dependency_path)
  string(TOLOWER "${_dependency_path}" _dependency_path_lower)
  string(FIND "${_dependency_path_lower}" [==[@OPENSKY_CUDA_BIN_PREFIX@]==] _cuda_runtime_index)
  if(_cuda_runtime_index EQUAL 0)
    file(COPY "${_dependency}" DESTINATION [==[@OPENSKY_INSTALL_PREFIX@]==])
  endif()
endforeach()
foreach(_dependency IN LISTS _unresolved)
  get_filename_component(_dependency_name "${_dependency}" NAME)
  string(TOLOWER "${_dependency_name}" _dependency_name)
  # This DLL is installed by the NVIDIA display driver, not the Toolkit.
  if(NOT _dependency_name STREQUAL [==[nvcuda.dll]==])
    message(FATAL_ERROR "Unresolved CUDA runtime dependency: ${_dependency}")
  endif()
endforeach()
]=])
string(CONFIGURE "${_collector_content}" _collector_content @ONLY)
file(WRITE "${_collector}" "${_collector_content}")

install(SCRIPT "${_collector}")
