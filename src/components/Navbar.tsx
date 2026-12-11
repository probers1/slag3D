import React, { useState, useEffect, useRef } from 'react';
import {
  Heart,
  User as UserIcon,
  Shield,
  Lock,
  LogOut,
  Upload,
  Tag,
  Menu,
  X,
  ChevronDown,
  Folder,
} from 'lucide-react';
import { User } from '../types';

interface NavbarProps {
  user: User | null;
  activeTab: 'all' | 'mine' | 'favorites' | 'collections' | 'tags';
  onTabChange: (tab: 'all' | 'mine' | 'favorites' | 'collections' | 'tags') => void;
  onOpenUpload: () => void;
  onOpenFolderImport: () => void;
  onOpenAdmin: () => void;
  onOpenPasswordModal: () => void;
  onLogout: () => void;
  onOpenLogin: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  user,
  activeTab,
  onTabChange,
  onOpenUpload,
  onOpenFolderImport,
  onOpenAdmin,
  onOpenPasswordModal,
  onLogout,
  onOpenLogin,
}) => {
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isUserDropdownOpen, setIsUserDropdownOpen] = useState(false);
  const [isUploadDropdownOpen, setIsUploadDropdownOpen] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const wordmarkRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const requiredWidthRef = useRef<number>(user ? 960 : 680);

  useEffect(() => {
    if (user) {
      requiredWidthRef.current = Math.max(requiredWidthRef.current, 960);
    } else {
      requiredWidthRef.current = Math.max(requiredWidthRef.current, 680);
    }
  }, [user]);

  useEffect(() => {
    const checkOverflow = () => {
      if (!containerRef.current) return;
      const containerWidth = containerRef.current.clientWidth;

      if (!isOverflowing && wordmarkRef.current && toolbarRef.current) {
        const wordmarkWidth = wordmarkRef.current.offsetWidth;
        const toolbarWidth = toolbarRef.current.scrollWidth;
        const totalNeeded = wordmarkWidth + toolbarWidth + 64;
        if (totalNeeded > 0) {
          requiredWidthRef.current = totalNeeded;
        }
      }

      if (containerWidth < requiredWidthRef.current) {
        setIsOverflowing(true);
      } else {
        setIsOverflowing(false);
        setIsMenuOpen(false);
        setIsUserDropdownOpen(false);
      }
    };

    checkOverflow();

    const observer = new ResizeObserver(() => {
      checkOverflow();
    });

    if (containerRef.current) {
      observer.observe(containerRef.current);
    }

    window.addEventListener('resize', checkOverflow);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', checkOverflow);
    };
  }, [isOverflowing, user, activeTab]);

  const handleTabClick = (tab: 'all' | 'mine' | 'favorites' | 'collections' | 'tags') => {
    onTabChange(tab);
    setIsMenuOpen(false);
    setIsUserDropdownOpen(false);
  };

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsMenuOpen(false);
        setIsUserDropdownOpen(false);
        setIsUploadDropdownOpen(false);
      }
    };

    if (isMenuOpen || isUserDropdownOpen || isUploadDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isMenuOpen, isUserDropdownOpen, isUploadDropdownOpen]);

  return (
    <header className="sticky top-0 z-40 bg-[#16161a]/95 backdrop-blur-md border-b border-[#262630] px-4 lg:px-8 py-3.5">
      <div
        ref={containerRef}
        className="max-w-[1920px] w-full mx-auto flex items-center justify-between gap-6"
      >
        {/* Zone 1: Brand Wordmark */}
        <div ref={wordmarkRef} className="flex items-center gap-3 shrink-0">
          <button
            onClick={() => handleTabClick('all')}
            className="flex items-center gap-2.5 text-left group focus:outline-none"
          >
            <div className="w-9 h-9 rounded-lg bg-blue-600/20 border border-blue-500/40 flex items-center justify-center text-blue-400 group-hover:bg-blue-600/30 group-hover:border-blue-400 transition-all overflow-hidden">
              <img src="/favicon.png" alt="SLAG3D" className="w-5 h-5" />
            </div>
            <div>
              <span className="text-xl font-bold tracking-tight text-white font-['Plus_Jakarta_Sans',sans-serif]">
                SLAG<span className="text-blue-500">3D</span>
              </span>
              <span className="hidden sm:inline-block ml-2 text-[10px] tracking-wider uppercase text-neutral-400 font-mono">
                Asset Vault
              </span>
            </div>
          </button>
        </div>

        {/* Mobile Hamburger Button - Visible when overflowing OR on small screens */}
        <button onClick={() => setIsMenuOpen(true)} className={isOverflowing ? '' : 'sm:hidden'}>
          <Menu className="w-5 h-5" />
        </button>

        {/* Desktop Toolbar - Hidden on mobile when overflowing */}
        {!isOverflowing && (
          <div ref={toolbarRef} className="hidden sm:flex items-center gap-6 shrink-0">
            {/* Navigation Links */}
            <nav className="flex items-center gap-1.5 p-1 bg-[#1c1c23] border border-[#2d2d38] rounded-xl text-sm font-medium">
              <button
                onClick={() => handleTabClick('all')}
                className={
                  activeTab === 'all'
                    ? 'px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 bg-blue-600 text-white shadow-sm font-semibold'
                    : 'px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 text-neutral-400 hover:text-white hover:bg-white/5'
                }
              >
                All Models
              </button>
              {user && (
                <>
                  <button
                    onClick={() => handleTabClick('mine')}
                    className={
                      activeTab === 'mine'
                        ? 'px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 bg-blue-600 text-white shadow-sm font-semibold'
                        : 'px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 text-neutral-400 hover:text-white hover:bg-white/5'
                    }
                  >
                    My Models
                  </button>
                  <button
                    onClick={() => handleTabClick('favorites')}
                    className={
                      activeTab === 'favorites'
                        ? 'flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 bg-blue-600 text-white shadow-sm font-semibold'
                        : 'flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 text-neutral-400 hover:text-white hover:bg-white/5'
                    }
                  >
                    <Heart className="w-3.5 h-3.5 fill-current" />
                    Favorites
                  </button>
                </>
              )}
              <button
                onClick={() => handleTabClick('tags')}
                className={
                  activeTab === 'tags'
                    ? 'flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 bg-blue-600 text-white shadow-sm font-semibold'
                    : 'flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 text-neutral-400 hover:text-white hover:bg-white/5'
                }
              >
                <Tag className="w-3.5 h-3.5" />
                Tags
              </button>
            </nav>

            {/* Actions & Account Controls */}
            <div className="flex items-center gap-2.5 shrink-0">
              {user ? (
                <>
                  {/* Upload split button: main action + folder-import dropdown */}
                  <div className="relative">
                  <div className="flex items-stretch">
                    <button
                      onClick={onOpenUpload}
                      className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 rounded-l-lg hover:bg-blue-500 shadow-md shadow-blue-600/20 active:scale-98 transition-all whitespace-nowrap shrink-0"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      Upload Model
                    </button>
                    <button
                      onClick={() => setIsUploadDropdownOpen(!isUploadDropdownOpen)}
                      title="Upload options"
                      className="flex items-center px-1.5 bg-blue-600 rounded-r-lg hover:bg-blue-500 border-l border-blue-500/40 transition-all shrink-0"
                    >
                      <ChevronDown
                        className={`w-3 h-3 text-white transition-all ${isUploadDropdownOpen ? 'rotate-180' : ''}`}
                      />
                    </button>
                  </div>

                  {isUploadDropdownOpen && (
                    <div className="absolute right-0 top-full mt-2 w-48 bg-[#1a1a20] border border-[#2d2d38] rounded-xl py-2 shadow-xl z-50">
                      <button
                        onClick={() => {
                          onOpenUpload();
                          setIsUploadDropdownOpen(false);
                        }}
                        className="flex items-center gap-2 w-full px-4 py-2 text-xs text-neutral-400 hover:text-white hover:bg-[#23232c] transition-all"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        Upload Files
                      </button>
                      {user.role === 'admin' && (
                        <button
                          onClick={() => {
                            onOpenFolderImport();
                            setIsUploadDropdownOpen(false);
                          }}
                          title="Admin only"
                          className="flex items-center gap-2 w-full px-4 py-2 text-xs text-neutral-400 hover:text-cyan-400 hover:bg-[#23232c] transition-all"
                        >
                          <Folder className="w-3.5 h-3.5" />
                          Import Folder
                        </button>
                      )}
                    </div>
                  )}
                  </div>

                  {/* User account dropdown trigger */}
                  <div className="relative">
                    <button
                      onClick={() => setIsUserDropdownOpen(!isUserDropdownOpen)}
                      className="flex items-center gap-2 pl-2 pr-3 py-1 bg-[#1f1f27] border border-[#2f2f3d] rounded-lg text-xs hover:bg-[#252530] transition-all"
                    >
                      <div className="w-5 h-5 rounded-full bg-blue-600/30 text-blue-400 flex items-center justify-center font-bold text-[10px]">
                        {user.username.charAt(0).toUpperCase()}
                      </div>
                      <span className="font-medium text-white max-w-[90px] truncate">
                        {user.username}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.2 bg-blue-900/60 text-blue-300 rounded font-mono">
                        {user.role}
                      </span>
                      <ChevronDown
                        className={`w-3 h-3 text-neutral-400 transition-all ${isUserDropdownOpen ? 'rotate-180' : ''}`}
                      />
                    </button>

                    {/* User dropdown menu */}
                    {isUserDropdownOpen && (
                      <div className="absolute right-0 top-full mt-2 w-48 bg-[#1a1a20] border border-[#2d2d38] rounded-xl py-2 shadow-xl z-50">
                        {user.role === 'admin' && (
                          <button
                            onClick={onOpenAdmin}
                            title="Admin Console"
                            className="flex items-center gap-2 w-full px-4 py-2 text-xs text-neutral-400 hover:text-amber-400 hover:bg-[#23232c] transition-all"
                          >
                            <Shield className="w-3.5 h-3.5" />
                            Admin
                          </button>
                        )}
                        <button
                          onClick={() => {
                            onOpenPasswordModal();
                            setIsUserDropdownOpen(false);
                          }}
                          className="flex items-center gap-2 w-full px-4 py-2 text-xs text-neutral-400 hover:text-white hover:bg-[#23232c] transition-all"
                        >
                          <Lock className="w-3.5 h-3.5" />
                          Password
                        </button>
                        <button
                          onClick={() => {
                            onLogout();
                            setIsUserDropdownOpen(false);
                          }}
                          className="flex items-center gap-2 w-full px-4 py-2 text-xs text-red-400 hover:bg-red-500/10 transition-all"
                        >
                          <LogOut className="w-3.5 h-3.5" />
                          Log out
                        </button>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <button
                  onClick={onOpenLogin}
                  className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-500 transition-all whitespace-nowrap shrink-0"
                >
                  <UserIcon className="w-3.5 h-3.5" />
                  Sign In
                </button>
              )}
            </div>
          </div>
        )}

        {/* Hamburger menu overlay when overflowing on desktop OR on mobile */}
        {isOverflowing && isMenuOpen && (
          <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-start justify-center pt-4">
            <div
              className="bg-[#1a1a20] rounded-xl border border-[#2d2d38] p-4 w-11/12 max-w-sm max-h-[80vh] overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-lg font-semibold text-white">Menu</h3>
                <button
                  onClick={() => setIsMenuOpen(false)}
                  className="p-1 text-neutral-400 hover:text-white hover:bg-[#23232c] border border-transparent hover:border-[#333340] rounded transition-all"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <nav className="flex flex-col gap-1 mb-4">
                <button
                  onClick={() => {
                    handleTabClick('all');
                    setIsMenuOpen(false);
                  }}
                  className={
                    activeTab === 'all'
                      ? 'px-3 py-2 rounded-lg transition-all text-left bg-blue-600 text-white font-semibold'
                      : 'px-3 py-2 rounded-lg transition-all text-left text-neutral-400 hover:text-white hover:bg-[#23232c]'
                  }
                >
                  All Models
                </button>
                {user && (
                  <>
                    <button
                      onClick={() => {
                        handleTabClick('mine');
                        setIsMenuOpen(false);
                      }}
                      className={
                        activeTab === 'mine'
                          ? 'px-3 py-2 rounded-lg transition-all text-left bg-blue-600 text-white font-semibold'
                          : 'px-3 py-2 rounded-lg transition-all text-left text-neutral-400 hover:text-white hover:bg-[#23232c]'
                      }
                    >
                      My Models
                    </button>
                    <button
                      onClick={() => {
                        handleTabClick('favorites');
                        setIsMenuOpen(false);
                      }}
                      className={
                        activeTab === 'favorites'
                          ? 'flex items-center gap-2 px-3 py-2 rounded-lg transition-all text-left bg-blue-600 text-white font-semibold'
                          : 'flex items-center gap-2 px-3 py-2 rounded-lg transition-all text-left text-neutral-400 hover:text-white hover:bg-[#23232c]'
                      }
                    >
                      <Heart className="w-4 h-4" />
                      Favorites
                    </button>
                  </>
                )}
                <button
                  onClick={() => {
                    handleTabClick('tags');
                    setIsMenuOpen(false);
                  }}
                  className={
                    activeTab === 'tags'
                      ? 'flex items-center gap-2 px-3 py-2 rounded-lg transition-all text-left bg-blue-600 text-white font-semibold'
                      : 'flex items-center gap-2 px-3 py-2 rounded-lg transition-all text-left text-neutral-400 hover:text-white hover:bg-[#23232c]'
                  }
                >
                  <Tag className="w-4 h-4" />
                  Tags
                </button>
              </nav>

              {user ? (
                <div className="flex flex-col gap-2">
                  <button
                    onClick={() => {
                      onOpenUpload();
                      setIsMenuOpen(false);
                    }}
                    className="flex items-center gap-2 px-3 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-500 transition-all justify-center"
                  >
                    <Upload className="w-4 h-4" />
                    Upload Model
                  </button>

                  {user.role === 'admin' && (
                    <button
                      onClick={() => {
                        onOpenFolderImport();
                        setIsMenuOpen(false);
                      }}
                      title="Admin only"
                      className="flex items-center gap-2 px-3 py-2 text-xs font-semibold text-cyan-400 bg-[#1f1f27] border border-cyan-800 rounded-lg hover:bg-cyan-900/20 transition-all justify-center"
                    >
                      <Folder className="w-4 h-4" />
                      Import Folder
                    </button>
                  )}

                  {/* User account section - username triggers dropdown */}
                  <div
                    onClick={() => setIsUserDropdownOpen(!isUserDropdownOpen)}
                    className="flex items-center gap-2 p-2 bg-[#1f1f27] border border-[#2f2f3d] rounded-lg text-xs cursor-pointer hover:bg-[#252530] transition-all"
                  >
                    <div className="w-5 h-5 rounded-full bg-blue-600/30 text-blue-400 flex items-center justify-center font-bold text-[10px]">
                      {user.username.charAt(0).toUpperCase()}
                    </div>
                    <span className="font-medium text-white max-w-[70px] truncate">
                      {user.username}
                    </span>
                    <span className="text-[10px] px-1.5 py-0.2 bg-blue-900/60 text-blue-300 rounded font-mono">
                      {user.role}
                    </span>
                    <ChevronDown
                      className={`w-3 h-3 text-neutral-400 ml-1 transition-all ${isUserDropdownOpen ? 'rotate-180' : ''}`}
                    />
                  </div>

                  {/* User dropdown menu */}
                  {isUserDropdownOpen && (
                    <>
                      {user.role === 'admin' && (
                        <button
                          onClick={() => {
                            onOpenAdmin();
                            setIsMenuOpen(false);
                            setIsUserDropdownOpen(false);
                          }}
                          title="Admin Console"
                          className="flex items-center gap-2 w-full px-3 py-2 text-xs font-semibold text-neutral-400 hover:text-amber-400 hover:bg-[#23232c] border border-transparent hover:border-amber-500/30 rounded-lg transition-all justify-center"
                        >
                          <Shield className="w-4 h-4" />
                          Admin
                        </button>
                      )}
                      <button
                        onClick={() => {
                          onOpenPasswordModal();
                          setIsMenuOpen(false);
                          setIsUserDropdownOpen(false);
                        }}
                        className="flex items-center gap-2 w-full px-3 py-2 text-xs text-neutral-400 hover:text-white hover:bg-[#23232c] rounded-lg transition-all justify-center"
                      >
                        <Lock className="w-4 h-4" />
                        Change Password
                      </button>
                    </>
                  )}

                  <button
                    onClick={() => {
                      onLogout();
                      setIsMenuOpen(false);
                      setIsUserDropdownOpen(false);
                    }}
                    title="Log out"
                    className="flex items-center gap-2 px-3 py-2 text-xs text-red-400 hover:bg-red-500/10 rounded-lg transition-all justify-center"
                  >
                    <LogOut className="w-4 h-4" />
                    Log out
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => {
                    onOpenLogin();
                    setIsMenuOpen(false);
                  }}
                  className="flex items-center gap-2 px-3 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-500 transition-all justify-center"
                >
                  <UserIcon className="w-4 h-4" />
                  Sign In
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </header>
  );
};
