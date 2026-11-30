import os
import sys

# Add agents/nanonavs-road-anomaly directory to path
current_dir = os.path.dirname(os.path.abspath(__file__))
root_dir = os.path.dirname(current_dir)
agents_app_dir = os.path.join(root_dir, "agents", "nanonavs-road-anomaly")

if agents_app_dir not in sys.path:
    sys.path.insert(0, agents_app_dir)
if root_dir not in sys.path:
    sys.path.insert(0, root_dir)

from server import app
